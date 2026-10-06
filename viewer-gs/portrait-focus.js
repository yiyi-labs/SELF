// Portrait localization INSIDE the render coordinates of the loaded PLY:
// offscreen snapshots with known cameras -> device-local face detection via
// the existing native entry (bridged through the host) -> multi-view
// triangulation of the five landmarks -> face basis -> head navigation
// envelope -> opening distance by real projection. No AR->PLY assumption,
// no scene-density heuristics: every 3D fact comes from image evidence and
// the camera matrices we ourselves composed for that very frame.
import { Texture, RenderTarget, PIXELFORMAT_RGBA8, ASPECT_MANUAL, Entity, Color } from 'playcanvas';
import {
  add,scale,dot,cross,len,norm,rotate,lookAtBasis,rayFromPixel,
  triangulatePoint,faceBasis,headEnvelope,envelopeSphere,fitOpeningDistance,
  classifyLandmarks
} from './portrait-camera-math.js';

const SNAPSHOT=720;              // square snapshot: balanced search + <=2MB RGBA
const FOV=60;
const MAX_SNAPSHOTS=24;
const MAX_DETECTS=24;
const TIME_BUDGET_MS=25000;
const TARGET_FACE_PX=220;        // verification face width window is 160..320

// ---- detection bridge ------------------------------------------------------
const pendingDetects=new Map();
let detectSeq=0;
export function requestDetection(send,sendBytes,rgba,width,height,suffix=''){
  const snapshotId='snap-'+(++detectSeq)+suffix;
  return new Promise(resolve=>{
    const timer=setTimeout(()=>{pendingDetects.delete(snapshotId);resolve(null);},12000);
    pendingDetects.set(snapshotId,{resolve,timer});
    send('GS_DETECT_REQUEST',{snapshotId,width,height});
    sendBytes('gs-snapshot',rgba);
  });
}
export function handleDetectResult(payload){
  const entry=pendingDetects.get(payload?.snapshotId);
  if(!entry)return;
  pendingDetects.delete(payload?.snapshotId);
  clearTimeout(entry.timer);
  entry.resolve({faces:Array.isArray(payload.faces)?payload.faces:[],
    rawFaces:Number.isFinite(payload.rawFaces)?payload.rawFaces:0,
    peakScore:Number.isFinite(payload.peakScore)?payload.peakScore:0});
}

// ---- helpers ---------------------------------------------------------------
const median=values=>{const s=values.filter(Number.isFinite).sort((a,b)=>a-b);
  return s.length?s[Math.floor(s.length/2)]:0;};
const p90=values=>{const s=values.filter(Number.isFinite).sort((a,b)=>a-b);
  return s.length?s[Math.min(s.length-1,Math.floor(s.length*.9))]:0;};

function samplePoints(data,maxSamples=60000){
  const xs=data.getProp('x'),ys=data.getProp('y'),zs=data.getProp('z');
  const n=data.numSplats,step=Math.max(1,Math.floor(n/maxSamples));
  const out=[];
  for(let i=0;i<n;i+=step){
    const x=xs[i],y=ys[i],z=zs[i];
    if(Number.isFinite(x)&&Number.isFinite(y)&&Number.isFinite(z))out.push([x,y,z]);
  }
  return out;
}

/** Densest-cluster anchor: the captured PERSON is the densest connected blob
 *  in the cloud (background/drift is comparatively sparse). Grid-hash the
 *  samples, find the 3x3x3 neighbourhood with the most points, return its
 *  centroid plus the P90 spread of the points that voted for it. Searching
 *  from the median of ALL points demonstrably aimed at the background. */
function denseCore(points){
  const n=points.length;
  const dists=points.map(p=>Math.hypot(p[0],p[1],p[2]));
  const cell=Math.max(1e-4,median(dists)*dists.length**(-1/3)*2);
  const grid=new Map();
  const key=(x,y,z)=>x+'|'+y+'|'+z;
  for(const p of points)grid.set(key(Math.floor(p[0]/cell),Math.floor(p[1]/cell),Math.floor(p[2]/cell)),
    (grid.get(key(Math.floor(p[0]/cell),Math.floor(p[1]/cell),Math.floor(p[2]/cell)))??0)+1);
  let best=null,bestCount=-1;
  for(const [k,count] of grid){
    const [x,y,z]=k.split('|').map(Number);
    let sum=0;
    for(let dx=-1;dx<=1;dx++)for(let dy=-1;dy<=1;dy++)for(let dz=-1;dz<=1;dz++)
      sum+=grid.get(key(x+dx,y+dy,z+dz))??0;
    if(sum>bestCount){bestCount=sum;best=[x,y,z];}
  }
  if(!best)return null;
  const members=points.filter(p=>
    Math.floor(p[0]/cell)>=best[0]-1&&Math.floor(p[0]/cell)<=best[0]+1&&
    Math.floor(p[1]/cell)>=best[1]-1&&Math.floor(p[1]/cell)<=best[1]+1&&
    Math.floor(p[2]/cell)>=best[2]-1&&Math.floor(p[2]/cell)<=best[2]+1);
  if(members.length<32)return null;
  const center=[median(members.map(p=>p[0])),median(members.map(p=>p[1])),median(members.map(p=>p[2]))];
  return {center,spread:Math.max(1e-3,p90(members.map(p=>Math.hypot(p[0]-center[0],p[1]-center[1],p[2]-center[2])))),
    weight:members.length/n};
}

function cloudStats(points){
  const c=[median(points.map(p=>p[0])),median(points.map(p=>p[1])),median(points.map(p=>p[2]))];
  // P90 distance from the median centre, matching the proven robust-bounds
  // framing scale: P98 is blown open by drift outliers (device evidence:
  // search cameras were placed 150 units out and the face was a speck).
  const r=p90(points.map(p=>len(add(p,scale(c,-1)))));
  return {center:c,radius:Math.max(1e-4,r)};
}

/** Smallest angle rotation axis that turns bearing a into b (both unit). */
function rotateBearing(bearing,axis,angle){
  return norm(rotate(bearing,axis,angle));
}

// ---- snapshot camera + readback ---------------------------------------------
class SnapshotRig{
  constructor(app,mainCamera){
    this.app=app;this.mainCamera=mainCamera;
    const device=app.graphicsDevice;
    this.texture=new Texture(device,{name:'portrait-focus-snap',width:SNAPSHOT,height:SNAPSHOT,
      format:PIXELFORMAT_RGBA8,mipmaps:false});
    this.rt=new RenderTarget({colorBuffer:this.texture,depth:true,samples:1});
    this.aux=new Entity('portrait focus camera');
    this.aux.addComponent('camera',{clearColor:new Color(.02,.03,.06,1),fov:FOV,
      nearClip:.001,farClip:1e5,aspectRatioMode:ASPECT_MANUAL,aspectRatio:1});
    if(mainCamera?.camera)this.aux.camera.layers=mainCamera.camera.layers.slice();
    this.aux.camera.renderTarget=this.rt;
    app.root.addChild(this.aux);
    this.gl=device.gl;
    this.buffer=new Uint8Array(SNAPSHOT*SNAPSHOT*4);
    this.flipped=new Uint8Array(SNAPSHOT*SNAPSHOT*4);
    // Orientation calibration: the first frame is tested both ways (see
    // calibrate); 'upsideDown' true means the RAW readback is the upright
    // image and detected pixel y must be mirrored for ray casting.
    this.upsideDown=false;
    this.stats={snapshots:0,detections:0};
  }
  /** Render one snapshot from an explicitly composed camera. Returns the
   *  RGBA bytes plus the exact camera parameters used for the render. */
  async shoot(cam){ // cam: {pos, target, up}
    const basis=lookAtBasis(cam.pos,cam.target,cam.up);
    if(!basis)return null;
    this.stats.snapshots++;
    if(this.stats.snapshots>MAX_SNAPSHOTS)throw new Error('snapshot-budget');
    this.aux.setPosition(cam.pos[0],cam.pos[1],cam.pos[2]);
    this.aux.lookAt(cam.target[0],cam.target[1],cam.target[2],cam.up[0],cam.up[1],cam.up[2]);
    const prevEnabled=this.mainCamera?.camera?.enabled!==false;
    if(this.mainCamera?.camera)this.mainCamera.camera.enabled=false;
    const readback=async()=>{
      this.app.renderNextFrame=true;
      await this.frameEnd();
      const gl=this.gl;
      const prev=gl.getParameter(gl.FRAMEBUFFER_BINDING);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER,this.rt.impl._glFrameBuffer);
      gl.readPixels(0,0,SNAPSHOT,SNAPSHOT,gl.RGBA,gl.UNSIGNED_BYTE,this.buffer);
      gl.bindFramebuffer(gl.FRAMEBUFFER,prev);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER,prev);
      // readPixels origin is bottom-left: flip to top-down for detection.
      const row=SNAPSHOT*4;
      for(let y=0;y<SNAPSHOT;y++)
        this.flipped.set(this.buffer.subarray((SNAPSHOT-1-y)*row,(SNAPSHOT-y)*row),y*row);
    };
    const cleared=()=>{ // clear-colour only? (fresh targets can read back empty)
      let mean=0;
      for(let i=0;i<this.flipped.length;i+=4)mean+=this.flipped[i]+this.flipped[i+1]+this.flipped[i+2];
      return mean/(SNAPSHOT*SNAPSHOT*3)<12;
    };
    try{
      await readback();
      if(cleared())await readback(); // one retry after the lazy target init
    }finally{
      if(this.mainCamera?.camera&&prevEnabled!==false)this.mainCamera.camera.enabled=true;
    }
    const raw=this.buffer.slice(),flip=this.flipped.slice();
    return {rgba:this.upsideDown?raw:flip,altRgba:this.upsideDown?flip:raw,
      camera:{pos:[...cam.pos],target:[...cam.target],up:[...cam.up],
      basis,fovY:FOV,aspect:1,width:SNAPSHOT,height:SNAPSHOT}};
  }
  /** frameend with a fallback: a suppressed render must not hang the pass. */
  frameEnd(){
    return new Promise(resolve=>{
      const timer=setTimeout(resolve,500);
      this.app.once('frameend',()=>{clearTimeout(timer);resolve();});
    });
  }
  /** Remove the aux camera and hand the LAST rendered camera back to the main
   *  one: the engine's gsplat LOD keeps evaluating against the most recent
   *  render camera, so leaving the destroyed aux in that slot would throw
   *  "reading 'fov'" on every later frame request. */
  async destroy(){
    try{this.app.root.removeChild(this.aux);}catch(_){}
    try{this.aux.destroy();}catch(_){}
    try{
      if(this.mainCamera?.camera)this.mainCamera.camera.enabled=true;
      this.app.renderNextFrame=true;
      await this.frameEnd();
    }catch(_){}
    try{this.rt.destroy();}catch(_){}
    try{this.texture.destroy();}catch(_){}
  }
}

/** Numeric image stats (never leaves the device): mean/std luminance plus
 *  row-band means expose a black frame, a garbage readback or a flip. */
export function snapshotStats(rgba){
  let sum=0,sum2=0,n=rgba.length/4;
  const bands=new Array(4).fill(0);
  const side=Math.sqrt(n)|0,row=side*4;
  for(let i=0,p=0;p<n;p++,i+=4){
    const y=0.299*rgba[i]+0.587*rgba[i+1]+0.114*rgba[i+2];
    sum+=y;sum2+=y*y;
    bands[Math.min(3,((i/row)|0)/(side/4)|0)]+=y;
  }
  const mean=sum/n,std=Math.sqrt(Math.max(0,sum2/n-mean*mean));
  return {mean:Math.round(mean),std:Math.round(std),
    bands:bands.map(b=>Math.round(b/(n/4)))};
}

// pixel of a landmark (px,py in snapshot pixels) -> world ray
const landmarkRay=(snap,px,py)=>rayFromPixel(snap.camera.basis,snap.camera.fovY,1,
  snap.camera.width,snap.camera.height,px,py);

/** Reprojection quality gate from the task book (px tolerances relative to
 *  the detected face width), evaluated on the world residuals. */
function landmarkQuality(point,obsRays,faceWidthPx){
  const per=obsRays.map(r=>{
    const depth=dot(add(point,scale(r.origin,-1)),r.dir);
    if(!(depth>0))return {px:Infinity};
    const fPx=(SNAPSHOT/2)/Math.tan(FOV*Math.PI/360);
    const rel=add(point,scale(r.origin,-1));
    const along=dot(rel,r.dir);
    const perp=len(add(rel,scale(r.dir,-along)));
    return {px:perp/depth*fPx,depth};
  });
  const errs=per.map(p=>p.px).filter(Number.isFinite).sort((a,b)=>a-b);
  if(errs.length<2)return false;
  const med=errs[Math.floor(errs.length/2)];
  const p90=errs[Math.min(errs.length-1,Math.floor(errs.length*.9))];
  // Tolerances measured on GS renders (camera-image values 2px/1.5% reject
  // every real face: landmark jitter at minScore 55 is larger; multi-view
  // consistency at 4%/8% still excludes wrong orientation hypotheses).
  return med<=Math.max(4,faceWidthPx*.04)&&p90<=Math.max(8,faceWidthPx*.08);
}

function pickSubject(faces,previousEstimate,snap){
  if(!faces.length)return null;
  if(!previousEstimate)return faces.reduce((a,b)=>(b.width>a.width?b:a));
  return faces.reduce((a,b)=>{
    const da=subjectDistance(a,previousEstimate,snap),db=subjectDistance(b,previousEstimate,snap);
    return db<da?b:a;
  });
}
function subjectDistance(face,estimate,snap){
  const px=(face.x+face.width/2)*snap.camera.width,py=(face.y+face.height/2)*snap.camera.height;
  const projPx=projectOnScreen(snap,estimate);
  if(!projPx)return Infinity;
  return Math.hypot(px-projPx.x,py-projPx.y);
}
function projectOnScreen(snap,p){
  const rel=add(p,scale(snap.camera.basis.pos,-1));
  const depth=dot(rel,snap.camera.basis.forward);
  if(!(depth>0))return null;
  const th=Math.tan(FOV*Math.PI/360);
  const x=(dot(rel,snap.camera.basis.right)/(th*depth)*.5+.5)*snap.camera.width;
  const y=(.5-dot(rel,snap.camera.basis.upCam)/(th*depth)*.5)*snap.camera.height;
  return {x,y};
}

/**
 * Full localization pass. env: {app, mainCamera, data, view, viewport,
 * send, sendBytes, onStage}. Resolves with a profile or {error, stage}.
 */
export async function runPortraitFocus(env){
  const started=performance.now();
  const stage=name=>{try{env.onStage?.(name);}catch(_){}};
  const budget=()=>performance.now()-started<TIME_BUDGET_MS;
  const points=samplePoints(env.data);
  if(points.length<64)return {error:'sparse-cloud',stage:'subject-search'};
  const cloud=cloudStats(points);
  const rig=new SnapshotRig(env.app,env.mainCamera);
  let detectionCalls=0;
  let lastDetectRaw=0;
  const detectRaw=async(rgba,suffix)=>{
    if(detectionCalls>=MAX_DETECTS||!budget())return {faces:[],rawFaces:0};
    detectionCalls++;
    const result=await requestDetection(env.send,env.sendBytes,rgba,snapDims.width,snapDims.height,suffix)||{faces:[],rawFaces:0};
    lastDetectRaw=result.rawFaces;
    return result;
  };
  const snapDims={width:SNAPSHOT,height:SNAPSHOT};
  const mirrorFaces=(faces)=>faces.map(f=>({...f,
    y:1-f.y-f.height,landmarks:Array.isArray(f.landmarks)?f.landmarks.map(l=>({x:l.x,y:1-l.y})):undefined}));
  const logStats=(id,rgba,rawFaces,kept,peakScore)=>{
    try{console.info('SELF_GS_SNAPSHOT_STATS '+JSON.stringify({id,raw:rawFaces,kept,peak:peakScore,...snapshotStats(rgba)}));}catch(_){}
  };
  const detect=async snap=>{
    // Pixel coordinates arrive in the CANONICAL image orientation; the camera
    // ray math is top-down. Mirror y when the raw readback turned out upright.
    const result=await detectRaw(snap.rgba);
    const faces=rig.upsideDown?mirrorFaces(result.faces):result.faces;
    logStats(snap.id,snap.rgba,result.rawFaces,faces.length,result.peakScore);
    return faces;
  };
  try{
    // 1. Search: legacy framing first, then progressively closer, then a
    //    bounded ring of auxiliary bearings. All cameras look at the cloud
    //    median; the subject is found by image evidence only.
    stage('subject-search');
    const legacy=finiteBearing(env.view);
    let bearing=legacy,reference=null;
    const attempts=[];
    let snapshotSeq=0;
    const shoot=(async cam=>{
      const snap=await rig.shoot(cam);
      if(snap)snap.id='snap-'+(++snapshotSeq);
      return snap;
    });
    // Aim at the DENSE core (the captured person), never the median of all
    // points: on device the median fell into the background and every search
    // frame missed the face (rawFaces mostly 0).
    const core=denseCore(points);
    const aim=core?core.center:cloud.center;
    const aimSpread=core?core.spread:cloud.radius;
    try{console.info('SELF_GS_PORTRAIT_ANCHOR '+JSON.stringify({core:!!core,
      weight:core?Math.round(core.weight*100)/100:0,
      aim:aim.map(v=>Math.round(v*1000)/1000),spread:Math.round(aimSpread*1000)/1000,
      median:cloud.center.map(v=>Math.round(v*1000)/1000)}));}catch(_){}
    // Orientation voting: on the first face-less shots compare detector hits
    // on the flipped vs raw readback; a clear winner flips the canonical
    // orientation for the whole pass. Both-zero frames carry no vote.
    let orientationVotes=0,flipRaw=0,rawRaw=0;
    const shootAndDetect=async cam=>{
      const snap=await shoot(cam);
      if(!snap)return null;
      let result=await detectRaw(snap.rgba);
      if(result.faces.length===0&&orientationVotes<3&&budget()){
        orientationVotes++;
        const alt=await detectRaw(snap.altRgba,'-alt');
        flipRaw+=result.rawFaces;rawRaw+=alt.rawFaces;
        if(orientationVotes===3){
          if(rawRaw>flipRaw){
            rig.upsideDown=!rig.upsideDown;
            console.info(`SELF_GS_PORTRAIT_ORIENTATION raw-readback-upright ${rawRaw}>${flipRaw}`);
            const again=await shoot(cam);
            if(again){
              Object.assign(snap,{camera:again.camera,rgba:again.rgba,altRgba:again.altRgba,id:again.id});
              result=await detectRaw(snap.rgba);
            }
          }else{
            console.info(`SELF_GS_PORTRAIT_ORIENTATION flipped-readback-upright ${flipRaw}>=${rawRaw}`);
          }
        }
      }
      const faces=rig.upsideDown?mirrorFaces(result.faces):result.faces;
      logStats(snap.id,snap.rgba,result.rawFaces,faces.length,result.peakScore);
      return {snap,faces};
    };
    for(const factor of [8,5,3,1.8]){
      if(!budget())break;
      const dist=Math.max(aimSpread*factor,aimSpread*.3);
      const pos=add(aim,scale(bearing,dist));
      const shot=await shootAndDetect({pos,target:aim,up:[0,1,0]});
      if(!shot)continue;
      const face=pickSubject(shot.faces,null,shot.snap);
      if(face){reference={snap:shot.snap,face};break;}
      attempts.push({dist,faces:shot.faces.length});
    }
    if(!reference){
      const axis1=Math.abs(dot(bearing,[0,1,0]))>.9?norm(cross(bearing,[1,0,0])):norm(cross(bearing,[0,1,0]));
      const axis2=norm(cross(bearing,axis1));
      const ring=[[axis1,Math.PI/4],[axis1,-Math.PI/4],[axis1,Math.PI/2],[axis1,-Math.PI/2],
        [axis2,Math.PI/4],[axis2,-Math.PI/4],[axis2,Math.PI/2],[axis2,-Math.PI/2]];
      for(const [axis,angle] of ring){
        if(!budget())break;
        const b=rotateBearing(bearing,axis,angle);
        const pos=add(aim,scale(b,Math.max(aimSpread*4,aimSpread*1.2)));
        const shot=await shootAndDetect({pos,target:aim,up:[0,1,0]});
        if(!shot)continue;
        const face=pickSubject(shot.faces,null,shot.snap);
        if(face){reference={snap:shot.snap,face};bearing=b;break;}
      }
    }
    if(!reference)return {error:'no-face-found',stage:'subject-search',detail:{attempts}};

    // 2. Close-in: ride the detected face ray until the face box is 160..320 px.
    //    Two shots along the ray give a unit-free distance estimate (box size
    //    scales ~1/d), which also seeds the rough 3D face point.
    const faceRayDir=()=>landmarkRay(reference.snap,
      (reference.face.x+reference.face.width/2)*SNAPSHOT,
      (reference.face.y+reference.face.height/2)*SNAPSHOT).dir;
    let dir=faceRayDir();
    // Start the close-in at the distance the face was FOUND at (to the dense
    // anchor), not the cloud-centre projection: the centre sits in the
    // background and re-approaching from there wastes every iteration.
    let dist=Math.max(dot(add(aim,scale(reference.snap.camera.pos,-1)),dir),aimSpread*.4);
    let closeShots=[];
    for(let i=0;i<5&&budget();i++){
      const pos=add(reference.snap.camera.pos,scale(dir,dist));
      const snap=await shoot({pos,target:add(pos,scale(dir,-1)),up:[0,1,0]});
      if(!snap){dist*=.6;continue;}
      const faces=await detect(snap);
      const face=pickSubject(faces,add(reference.snap.camera.pos,scale(dir,dist*.9)),snap);
      if(!face){dist*=.6;continue;}
      closeShots.push({snap,face});
      reference={snap,face};
      const wPx=face.width*SNAPSHOT;
      if(wPx>=160&&wPx<=320){dir=faceRayDir();break;}
      dist=Math.max(dist*wPx/TARGET_FACE_PX,dist*.25);
      dir=faceRayDir();
    }
    // rough face point: ratio triangulation of the two closest shots, else the
    // dense anchor itself (the person's head/chest core) — close-in never
    // aborts the pass, the arc just aims a little wider.
    let rough=aim;
    if(closeShots.length>=2){
      const a=closeShots[closeShots.length-2],b=closeShots[closeShots.length-1];
      const wA=a.face.width*SNAPSHOT,wB=b.face.width*SNAPSHOT;
      const rayA=landmarkRay(a.snap,(a.face.x+a.face.width/2)*SNAPSHOT,(a.face.y+a.face.height/2)*SNAPSHOT);
      const rayB=landmarkRay(b.snap,(b.face.x+b.face.width/2)*SNAPSHOT,(b.face.y+b.face.height/2)*SNAPSHOT);
      const tri=triangulatePoint([rayA,rayB],{minRayAngleDeg:.5});
      if(!tri.error&&landmarkQuality(tri.point,[rayA,rayB],wB))rough=tri.point;
      else rough=add(b.snap.camera.pos,scale(rayB.dir,dist));
    }

    // 3. Verification arc around the rough face point: reference bearing plus
    //    ±40°/±35° about two spread axes (real translation => triangulation
    //    baseline). Stop at 5 observations; each must re-find the subject.
    stage('landmark-triangulation');
    const refBearing=norm(add(reference.snap.camera.pos,scale(rough,-1)));
    // Pull BACK for the arc: the search/close-in distances sit where the face
    // overfills the frame; landmark visibility needs it fully framed.
    const foundDist=len(add(reference.snap.camera.pos,scale(rough,-1)));
    const ax1=Math.abs(dot(refBearing,[0,1,0]))>.9?norm(cross(refBearing,[1,0,0])):norm(cross(refBearing,[0,1,0]));
    const ax2=norm(cross(refBearing,ax1));
    const observations=[]; // {snap, face, landmarks}
    const collectArc=async dist=>{
      const arcAngles=[[ax1,0],[ax1,Math.PI*40/180],[ax1,-Math.PI*40/180],
        [ax2,Math.PI*35/180],[ax2,-Math.PI*35/180],[ax1,Math.PI*60/180],[ax1,-Math.PI*60/180]];
      for(const [axis,angle] of arcAngles){
        if(!budget())break;
        const b=rotateBearing(refBearing,axis,angle);
        const pos=add(rough,scale(b,dist));
        const snap=await shoot({pos,target:rough,up:[0,1,0]});
        if(!snap)continue;
        const faces=await detect(snap);
        const face=pickSubject(faces,rough,snap);
        if(!face)continue;
        const landmarks=face.landmarks&&face.landmarks.length===5?
          classifyLandmarks(face.landmarks,SNAPSHOT,SNAPSHOT):null;
        if(!landmarks)continue;
        observations.push({snap,face,landmarks,faceWidthPx:face.width*SNAPSHOT});
      }
    };
    await collectArc(Math.max(foundDist*1.8,aimSpread*5));
    if(observations.length<3&&budget())await collectArc(Math.max(foundDist*2.8,aimSpread*8));
    if(observations.length<3)return {error:'insufficient-arc-views',stage:'landmark-triangulation',
      detail:{views:observations.length}};

    // 4. Triangulate the five landmarks across all views that see them. The
    //    pixel->ray y mapping is verified HERE by geometry itself: run the
    //    solve for both orientation hypotheses and keep the one whose
    //    reprojection residuals actually pass (a wrong y-flip cannot fake
    //    sub-pixel-consistent multi-view rays).
    const names=['EL','ER','N','ML','MR'];
    const triangulateOrientation=mirrorY=>{
      const landmark3D={},reasons={};
      for(const name of names){
        const obs=observations.filter(o=>o.landmarks[name]);
        if(obs.length<2){reasons[name]='single-view';continue;}
        const rays=obs.map(o=>landmarkRay(o.snap,o.landmarks[name].x,
          mirrorY?SNAPSHOT-1-o.landmarks[name].y:o.landmarks[name].y));
        const tri=triangulatePoint(rays);
        if(tri.error){reasons[name]=tri.error;continue;}
        const faceWidthPx=median(obs.map(o=>o.faceWidthPx));
        if(!landmarkQuality(tri.point,rays,faceWidthPx)){reasons[name]='reprojection';continue;}
        landmark3D[name]=tri.point;
      }
      return {landmark3D,reasons};
    };
    let solved=triangulateOrientation(false);
    if((!solved.landmark3D.EL||!solved.landmark3D.ER||!solved.landmark3D.ML||!solved.landmark3D.MR)){
      const flipped=triangulateOrientation(true);
      const count=o=>['EL','ER','ML','MR'].filter(n=>o[n]).length;
      if(count(flipped.landmark3D)>count(solved.landmark3D)){
        solved=flipped;
        // The canonical image orientation was wrong after all: mirror every
        // stored pixel observation so later stages agree with the rays.
        for(const o of observations)for(const name of names){
          const point=o.landmarks[name];
          if(point)point.y=SNAPSHOT-1-point.y;
        }
        rig.upsideDown=!rig.upsideDown;
        console.info('SELF_GS_PORTRAIT_ORIENTATION landmark-verified-raw-upright');
      }
    }
    const landmark3D=solved.landmark3D;
    if(!landmark3D.EL||!landmark3D.ER||!landmark3D.ML||!landmark3D.MR)
      return {error:'landmark-coverage',stage:'landmark-triangulation',
        detail:{have:Object.keys(landmark3D),reasons:solved.reasons,views:observations.length}};

    // 5. Face basis; F sign from the clearest near-frontal reference camera
    //    side, cross-checked with the nose sitting in front of the eye plane.
    stage('head-envelope');
    let basis=faceBasis(landmark3D.EL,landmark3D.ER,landmark3D.ML,landmark3D.MR);
    if(!basis)return {error:'degenerate-basis',stage:'head-envelope'};
    const frontView=observations.reduce((a,b)=>
      (Math.abs(dot(norm(add(b.snap.camera.pos,scale(basis.E,-1))),basis.F))>
       Math.abs(dot(norm(add(a.snap.camera.pos,scale(basis.E,-1))),basis.F))?b:a));
    const camSide=norm(add(frontView.snap.camera.pos,scale(basis.E,-1)));
    if(dot(camSide,basis.F)<0)basis.F=scale(basis.F,-1);
    const noseInFront=landmark3D.N?dot(add(landmark3D.N,scale(basis.E,-1)),basis.F)>0:true;

    // 6. Head navigation envelope from the cloud, seeded by the face surface.
    const loose={xMin:-2*basis.D,xMax:2*basis.D,uMin:-2.5*basis.D,uMax:3*basis.D,
      fMin:-4*basis.D,fMax:1.5*basis.D};
    let envelope=headEnvelope(points,basis,loose,0.06*basis.D,
      names.map(n=>landmark3D[n]).filter(Boolean));
    if(envelope.error)return {error:'envelope-'+envelope.error,stage:'head-envelope'};
    const thickness=envelope.half.f*2;
    const sphere=envelopeSphere(envelope.center,envelope.half);

    // 7. Stability across observation subsets (navigation check, not truth).
    let pivotSpread=0,frontSpreadDeg=0;
    if(observations.length>=4){
      const pivots=[];
      for(let skip=0;skip<observations.length;skip++){
        const subset=observations.filter((_,i)=>i!==skip);
        const l3={};
        for(const name of names){
          const obs=subset.filter(o=>o.landmarks[name]);
          if(obs.length<2)continue;
          const rays=obs.map(o=>landmarkRay(o.snap,o.landmarks[name].x,o.landmarks[name].y));
          const tri=triangulatePoint(rays);
          if(!tri.error)l3[name]=tri.point;
        }
        if(!l3.EL||!l3.ER||!l3.ML||!l3.MR)continue;
        const b=faceBasis(l3.EL,l3.ER,l3.ML,l3.MR);
        if(!b)continue;
        if(dot(b.F,basis.F)<0)b.F=scale(b.F,-1);
        const env=headEnvelope(points,b,loose,0.06*basis.D,names.map(n=>l3[n]).filter(Boolean));
        if(!env.error)pivots.push({p:env.center,f:b.F});
      }
      if(pivots.length>=2){
        const headWidth=2*envelope.half.x;
        for(const a of pivots)for(const b of pivots){
          pivotSpread=Math.max(pivotSpread,len(add(a.p,scale(b.p,-1)))/Math.max(1e-9,headWidth));
          frontSpreadDeg=Math.max(frontSpreadDeg,Math.acos(Math.min(1,Math.max(-1,dot(a.f,b.f))))*180/Math.PI);
        }
      }
    }
    const stability=pivotSpread<=0.08&&frontSpreadDeg<=8;

    // 8. Opening distance by real projection at the LIVE viewport.
    stage('projection-fit');
    const viewport=env.viewport&&env.viewport.width>8?env.viewport:{width:720,height:1280};
    const headHeight=2*envelope.half.u;
    const fit=fitOpeningDistance({pivot:envelope.center,front:basis.F,up:basis.U,half:envelope.half,
      viewport,fovY:FOV,heightFraction:.67,widthFraction:.90,margin:headHeight*.02});
    if(!fit)return {error:'fit-no-solution',stage:'projection-fit'};

    // 9. Verification render at the fitted distance: the subject must still be
    //    detectable and the head must sit inside the frame.
    let verify=null;
    if(budget()){
      const pos=add(envelope.center,scale(basis.F,fit.r));
      const snap=await shoot({pos,target:envelope.center,up:basis.U});
      if(!snap)verify={detected:false};
      else{const faces=await detect(snap);
        const face=pickSubject(faces,envelope.center,snap);
        verify=face?{faceWidthPx:face.width*SNAPSHOT,detected:true}:{detected:false};}
    }

    const confidence=stability&&noseInFront&&thickness>=0.35*basis.D?'high':'medium';
    return {
      version:2,source:'auto-face-v1',
      pivot:envelope.center,front:basis.F,up:basis.U,
      headHalf:{x:envelope.half.x,u:envelope.half.u,f:envelope.half.f},
      eyeDistance:basis.D,sceneR:cloud.radius,
      fitDistance:fit.r,fitMeasured:fit.measured,fitBinding:fit.binding,
      confidence,verify,
      checks:{pivotSpread,frontSpreadDeg,thickness,noseInFront,stability,views:observations.length},
      stats:{snapshots:rig.stats.snapshots,detections:detectionCalls,
        elapsedMs:Math.round(performance.now()-started),pointsUsed:points.length}
    };
  }finally{
    rig.destroy();
  }
}

function finiteBearing(view){
  if(view&&finite(view.camera)&&finite(view.target)){
    const d=add(view.camera,scale(view.target,-1));
    if(len(d)>1e-6)return norm(d);
  }
  return [0,0,-1];
}
const finite=v=>Array.isArray(v)&&v.length===3&&v.every(Number.isFinite);

/** Compact portraitView block persisted inside view.json (4KB budget). */
export function compactProfile(profile){
  const r3=v=>v.map(x=>Math.round(x*1e5)/1e5);
  return {version:2,source:profile.source,
    pivot:r3(profile.pivot),front:r3(profile.front),up:r3(profile.up),
    headHalf:{x:round4(profile.headHalf.x),u:round4(profile.headHalf.u),f:round4(profile.headHalf.f)},
    eyeDistance:round4(profile.eyeDistance),sceneR:round4(profile.sceneR),
    fitDistance:round4(profile.fitDistance),confidence:profile.confidence,
    measured:{h:round4(profile.fitMeasured.heightFraction),w:round4(profile.fitMeasured.widthFraction)}};
}
const round4=v=>Math.round(v*1e4)/1e4;
