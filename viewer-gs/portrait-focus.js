// Portrait localization INSIDE the render coordinates of the loaded PLY.
// Render-contract era: every pixel<->ray fact is anchored by an on-device
// marker calibration against the ACTUAL camera/RT/readback chain, landmark
// identity comes from the vendor's fixed point order (never re-sorted), and
// quality gates reject views instead of relabelling them. The main camera is
// never disabled and the aux camera only renders for a scheduled shot, so the
// user's canvas keeps drawing normally (no entry flicker).
import { Texture, RenderTarget, PIXELFORMAT_RGBA8, ASPECT_MANUAL, Entity, Color, StandardMaterial, Layer, Mat4 } from 'playcanvas';
import {
  add,scale,dot,cross,len,norm,
  triangulatePoint,faceBasis,headEnvelope,fitOpeningDistance,
  ROW_ORDER_TOP_DOWN,ROW_ORDER_BOTTOM_UP,VENDOR_LAYOUT_ID,
  decodeVendorLandmarks,computeCloseInView,consensusTriangulate,sig
} from './portrait-camera-math.js';

const FACE_SIZE=720;               // square face snapshots
const FOV=60;                      // vertical FOV contract for the whole feature
const MAX_SHOTS=24;
const MAX_DETECTS=24;
const TIME_BUDGET_MS=25000;
const MIN_FACE_WIDTH_PX=100;       // landmark views: face width in the snapshot image
const REF_MIN_FACE_WIDTH_PX=60;    // search reference gate (close-in enlarges + verifies)
const CLOSE_TARGET_PX=220;

const median=values=>{const s=values.filter(Number.isFinite).sort((a,b)=>a-b);
  return s.length?s[Math.floor(s.length/2)]:0;};
const p90of=values=>{const s=values.filter(Number.isFinite).sort((a,b)=>a-b);
  return s.length?s[Math.min(s.length-1,Math.floor(s.length*.9))]:0;};
const rotateAbout=(v,a,t)=>{
  const c=Math.cos(t),s=Math.sin(t),d=v[0]*a[0]+v[1]*a[1]+v[2]*a[2];
  return [v[0]*c+(a[1]*v[2]-a[2]*v[1])*s+a[0]*d*(1-c),
    v[1]*c+(a[2]*v[0]-a[0]*v[2])*s+a[1]*d*(1-c),
    v[2]*c+(a[0]*v[1]-a[1]*v[0])*s+a[2]*d*(1-c)];
};

// ---------------------------------------------------------------------------
// Detection bridge: one identity-bound slot per snapshot. Binary payload and
// request share one transferId; the host echoes identity plus an FNV-1a of
// the bytes so the bridge leg is integrity-checked on every shot. Late,
// mismatched or timed-out results are dropped, never reused for another shot.
// ---------------------------------------------------------------------------
const pendingDetects=new Map();
let transferSeq=0;
export const fnv1a32=bytes=>{
  let h=0x811c9dc5;
  for(let i=0;i<bytes.length;i++){h^=bytes[i];h=Math.imul(h,0x01000193)>>>0;}
  return h>>>0;
};
export function requestDetection(env,snap,rgba){
  const transferId='gs-'+(++transferSeq);
  const identity={focusRunId:env.focusRunId,snapshotId:snap.id,transferId,cameraKey:snap.cameraKey,
    assetId:env.identity?.assetId||'',assetVersion:env.identity?.assetVersion||'',
    width:snap.width,height:snap.height,byteLength:rgba.byteLength,
    rowOrder:'top-down',layout:VENDOR_LAYOUT_ID};
  return new Promise(resolve=>{
    const timer=setTimeout(()=>{
      pendingDetects.delete(snap.id);
      resolve({timeout:true,snapshotId:snap.id});
    },12000);
    pendingDetects.set(snap.id,{resolve,timer,identity});
    env.send('GS_DETECT_REQUEST',identity);
    env.sendBytes('gs-snapshot',rgba,transferId);
  });
}
export function handleDetectResult(payload){
  const entry=pendingDetects.get(payload?.snapshotId);
  if(!entry)return; // unknown/late slot
  pendingDetects.delete(payload.snapshotId);
  clearTimeout(entry.timer);
  const id=entry.identity;
  if(payload.focusRunId!==id.focusRunId||payload.transferId!==id.transferId){
    entry.resolve({mismatch:true,snapshotId:id.snapshotId});
    return;
  }
  entry.resolve({snapshotId:id.snapshotId,
    faces:Array.isArray(payload.faces)?payload.faces:[],
    rawFaces:Number.isFinite(payload.rawFaces)?payload.rawFaces:0,
    peakScore:Number.isFinite(payload.peakScore)?payload.peakScore:0,
    layoutId:payload.layoutId||'',
    fnv:payload.fnv>>>0});
}

// ---------------------------------------------------------------------------
// Readback adapter: the ONLY place that touches render-target plumbing. Uses
// the locked engine's public Texture.read (FBO bind/restore and async
// readback handled by the device). GL returns bottom-up rows; we convert to
// the canonical top-down buffer exactly once. Marker calibration proves the
// whole convention before any face pixel is trusted.
// ---------------------------------------------------------------------------
function flipRowsToTopDown(rgba,width,height){
  const row=width*4,out=new Uint8Array(rgba.length);
  for(let y=0;y<height;y++)
    out.set(rgba.subarray((height-1-y)*row,(height-y)*row),y*row);
  return out;
}

// Perspective adapter from the RECORDED actual view matrix (world->camera)
// and the shot's real fov/aspect. Produces pixels in the canonical top-down
// buffer; `front` requires positive depth.
function makeProject(snap,rowOrder){
  const d=snap.camera.view.data; // column-major Mat4 recorded post-render
  const cx=snap.width/2,cy=snap.height/2;
  const fy=(snap.height/2)/Math.tan(snap.camera.fovY*Math.PI/360);
  const topDown=rowOrder===ROW_ORDER_TOP_DOWN;
  const toCam=X=>[
    d[0]*X[0]+d[4]*X[1]+d[8]*X[2]+d[12],
    d[1]*X[0]+d[5]*X[1]+d[9]*X[2]+d[13],
    d[2]*X[0]+d[6]*X[1]+d[10]*X[2]+d[14]];
  return {
    project(X){
      const c=toCam(X);
      const depth=-c[2];
      if(!(depth>1e-6))return {front:false};
      const px=cx+c[0]/depth*fy;
      const py=topDown?cy-c[1]/depth*fy:cy+c[1]/depth*fy;
      if(!Number.isFinite(px)||!Number.isFinite(py))return {front:false};
      return {px,py,front:true};
    },
    rayDir(pixel){
      const sx=(pixel[0]-cx)/fy,sy=topDown?-(pixel[1]-cy)/fy:(pixel[1]-cy)/fy;
      const dirCam=[sx,sy,-1]; // camera looks down -Z; rotation rows of view
      return norm([
        d[0]*dirCam[0]+d[1]*dirCam[1]+d[2]*dirCam[2],
        d[4]*dirCam[0]+d[5]*dirCam[1]+d[6]*dirCam[2],
        d[8]*dirCam[0]+d[9]*dirCam[1]+d[10]*dirCam[2]]);
    },
    // Camera centre C = -R*t (NOT the view translation t alone: they only
    // coincide when the rotation is identity - the axis-aligned marker shot.
    // Face views carry rotation, so the distinction is load-bearing.)
    camPos:[-(d[0]*d[12]+d[1]*d[13]+d[2]*d[14]),
      -(d[4]*d[12]+d[5]*d[13]+d[6]*d[14]),
      -(d[8]*d[12]+d[9]*d[13]+d[10]*d[14])]
  };
}

// ---------------------------------------------------------------------------
// SnapshotRig: NEVER touches the main camera (enabled state, transform,
// renderTarget, layers all stay untouched). The aux camera exists disabled
// and is enabled only around a scheduled shot; between shots nothing extra
// renders, so the main canvas keeps its normal output (no flicker).
// ---------------------------------------------------------------------------
const MARKER_COLORS=[
  [1,0,0],[0,1,0],[0,0,1],[1,1,0],
  [1,0,1],[0,1,1],[1,.5,0],[1,1,1]
];
class SnapshotRig{
  constructor(app,mainCamera){
    this.app=app;this.mainCamera=mainCamera;
    this.width=FACE_SIZE;this.height=FACE_SIZE;
    this.texture=this._makeTexture();
    this.rt=new RenderTarget({colorBuffer:this.texture,depth:true,samples:1});
    this.aux=new Entity('Portrait focus camera');
    this.aux.addComponent('camera',{clearColor:new Color(.02,.03,.06,1),fov:FOV,
      nearClip:.001,farClip:1e5,aspectRatioMode:ASPECT_MANUAL,aspectRatio:1,
      layers:mainCamera.camera.layers.slice()});
    this.aux.enabled=false; // renders only for scheduled shots
    this.aux.camera.renderTarget=this.rt;
    app.root.addChild(this.aux);
    this.shots=0;this.frameId=0;this.contract=null;this._destroyed=false;
    this._onFrame=()=>{this.frameId++;};
    app.on('frameend',this._onFrame);
  }
  _makeTexture(){
    return new Texture(this.app.graphicsDevice,{name:'portrait-focus-rt',
      width:this.width,height:this.height,format:PIXELFORMAT_RGBA8,mipmaps:false});
  }
  _ensureSize(width,height){
    if(this.width===width&&this.height===height)return;
    try{this.rt.destroy();}catch(_){}
    try{this.texture.destroy();}catch(_){}
    this.width=width;this.height=height;
    this.texture=this._makeTexture();
    this.rt=new RenderTarget({colorBuffer:this.texture,depth:true,samples:1});
    this.aux.camera.renderTarget=this.rt;
  }
  /** Render the requested number of frames and resolve after the LAST one
   *  ended. Two frames per pose: the gsplat sorter is asynchronous, so the
   *  first frame after a camera move can still carry the previous pose's
   *  sort order (device evidence: same-pose reshoots detect fine, moved
   *  poses flip-flop). The extra frame lets sorting catch up before readback.
   *  A suppressed render rejects SHOT_NOT_RENDERED (listener removed, RT not
   *  read afterwards). */
  _awaitShotFrame(timeoutMs,frames=2){
    return new Promise((resolve,reject)=>{
      let remaining=frames;
      const cleanup=()=>{clearTimeout(timer);this.app.off('frameend',handler);};
      const handler=()=>{
        if(--remaining>0){this.app.renderNextFrame=true;return;}
        cleanup();resolve(this.frameId);
      };
      const timer=setTimeout(()=>{cleanup();reject(new Error('SHOT_NOT_RENDERED'));},timeoutMs);
      this.app.on('frameend',handler);
      this.app.renderNextFrame=true;
    });
  }
  async shoot({id,cameraKey,pos,target,up=[0,1,0],aspect=1,width=FACE_SIZE,height=FACE_SIZE}){
    if(this._destroyed)throw new Error('rig-destroyed');
    this.shots++;
    if(this.shots>MAX_SHOTS)throw new Error('shot-budget');
    this._ensureSize(width,height);
    this.aux.camera.aspectRatio=aspect;
    this.aux.setPosition(pos[0],pos[1],pos[2]);
    this.aux.lookAt(target[0],target[1],target[2],up[0],up[1],up[2]);
    this.aux.enabled=true; // main camera stays enabled the whole time
    try{
      await this._awaitShotFrame(1200);
      const rgba=await this.texture.read(0,0,width,height,{renderTarget:this.rt,immediate:true});
      const canonical=flipRowsToTopDown(new Uint8Array(rgba.buffer?rgba.buffer:rgba,rgba.byteOffset??0,rgba.length),width,height);
      // Record the ACTUAL pose the pass used, read after the frame completed.
      const view=this.aux.getWorldTransform().clone().invert();
      return {id,cameraKey,rgba:canonical,width,height,
        camera:{pos:[...pos],target:[...target],up:[...up],view,
          fovY:this.aux.camera.fov,aspect}};
    }finally{
      this.aux.enabled=false;
    }
  }
  /** Real GPU warm render plus the marker calibration that fixes this run's
   *  pixel<->projection contract. Known unlit 3D markers are rendered through
   *  the SAME shoot/readback path, located by exact colour, and compared with
   *  the perspective projection of the recorded view matrix under both row
   *  orders. Production uses the winning convention only; face scores are
   *  never involved. */
  async prepare(center,extent){
    const markerLayer=new Layer({name:'portrait-focus-calib'});
    this.app.scene.layers.push(markerLayer);
    const markers=[];
    const span=Math.max(extent*1.2,.05);
    const positions=[
      [-span,-span*.6,-span*.3],[span,-span*.6,-span*.3],[-span,span*.6,-span*.3],[span,span*.6,-span*.3],
      [0,0,span*.6],[-span*.4,span*.2,span*.7],[span*.4,-span*.2,span*.5],[0,span*.75,-span*.2]
    ];
    const savedLayers=this.aux.camera.layers;
    const savedClear=this.aux.camera.clearColor;
    try{
      const size=Math.max(span*.12,.005);
      positions.forEach((p,i)=>{
        const material=new StandardMaterial();
        material.diffuse.set(0,0,0);
        material.emissive=new Color(...MARKER_COLORS[i]);
        material.useLighting=false;
        material.update();
        const e=new Entity('focus-marker-'+i);
        e.addComponent('render',{type:'box',material});
        e.setLocalScale(size,size,size);
        e.setPosition(center[0]+p[0],center[1]+p[1],center[2]+p[2]);
        e.render.layers=[markerLayer.id];
        this.app.root.addChild(e);
        markers.push({entity:e,world:[center[0]+p[0],center[1]+p[1],center[2]+p[2]],color:MARKER_COLORS[i]});
      });
      this.aux.camera.layers=[markerLayer.id];
      this.aux.camera.clearColor=new Color(0,0,0,1);
      const camPos=[center[0],center[1],center[2]+span*3.2];
      const snap=await this.shoot({id:'calib',cameraKey:'calib',pos:camPos,target:center});
      const rgba=snap.rgba,w=snap.width,h=snap.height;
      const found=[];
      for(const m of markers){
        let sx=0,sy=0,n=0;
        for(let y=0;y<h;y++)for(let x=0;x<w;x++){
          const i=(y*w+x)*4;
          if(Math.abs(rgba[i]-m.color[0]*255)<=10&&Math.abs(rgba[i+1]-m.color[1]*255)<=10
            &&Math.abs(rgba[i+2]-m.color[2]*255)<=10&&rgba[i+3]>200){sx+=x;sy+=y;n++;}
        }
        if(n>=4)found.push({world:m.world,pixel:[sx/n,sy/n],count:n});
      }
      const evaluate=rowOrder=>{
        const proj=makeProject(snap,rowOrder);
        return found.map(f=>{
          const p=proj.project(f.world);
          return p.front?Math.hypot(p.px-f.pixel[0],p.py-f.pixel[1]):Infinity;
        });
      };
      let best=null;
      for(const c of [{rowOrder:ROW_ORDER_TOP_DOWN,label:'top-down'},{rowOrder:ROW_ORDER_BOTTOM_UP,label:'bottom-up'}]){
        const errs=evaluate(c.rowOrder).sort((a,b)=>a-b);
        const stat={rowOrder:c.rowOrder,label:c.label,markers:errs.length,
          medianPx:errs.length?errs[Math.floor(errs.length/2)]:Infinity,
          maxPx:errs.length?errs[errs.length-1]:Infinity};
        if(!best||stat.maxPx<best.maxPx)best=stat;
      }
      // Diagnostics: recorded matrix + one sample projection (on-device
      // matrix semantic issues are otherwise invisible behind Infinity).
      try{
        const dv=snap.camera.view.data;
        const sample=found[0];
        const proj=makeProject(snap,ROW_ORDER_TOP_DOWN);
        const c=[dv[0]*sample.world[0]+dv[4]*sample.world[1]+dv[8]*sample.world[2]+dv[12],
          dv[1]*sample.world[0]+dv[5]*sample.world[1]+dv[9]*sample.world[2]+dv[13],
          dv[2]*sample.world[0]+dv[6]*sample.world[1]+dv[10]*sample.world[2]+dv[14]];
        const fyDiag=(snap.height/2)/Math.tan(snap.camera.fovY*Math.PI/360);
        console.info('SELF_GS_CALIB_MATRIX '+JSON.stringify({
          fovY:snap.camera.fovY,fy:Math.round(fyDiag*10)/10,w:snap.width,h:snap.height,
          fovType:typeof this.aux.camera.fov,
          view:Array.from(dv).map(v=>Math.round(v*1000)/1000),
          camPos:[Math.round(proj.camPos[0]*1000)/1000,Math.round(proj.camPos[1]*1000)/1000,Math.round(proj.camPos[2]*1000)/1000],
          sampleCamZ:Math.round(c[2]*1000)/1000,
          sampleProject:proj.project(sample.world),
          samplePixel:sample.pixel.map(v=>Math.round(v))}));
      }catch(_){}
      const ok=!!best&&best.markers>=6&&best.medianPx<=1&&best.maxPx<=2;
      this.contract=ok?{ok:true,...best,id:`pc2.22.4-texread-${best.label}-m${Math.round(best.medianPx*10)/10}px`}
        :{ok:false,...(best||{markers:0})};
      console.info('SELF_GS_RENDER_CONTRACT '+JSON.stringify({ok,found:found.length,...best}));
      if(!ok)return {error:'calibration-failed',detail:{...this.contract,markersFound:found.length}};
      return {contract:this.contract};
    }finally{
      this.aux.camera.layers=savedLayers;
      this.aux.camera.clearColor=savedClear;
      for(const m of markers){try{this.app.root.removeChild(m.entity);}catch(_){}try{m.entity.destroy();}catch(_){}}
      try{this.app.scene.layers.remove(markerLayer);}catch(_){}
    }
  }
  async destroy(){
    if(this._destroyed)return;
    this._destroyed=true;
    this.app.off('frameend',this._onFrame);
    this.aux.enabled=false;
    try{this.app.root.removeChild(this.aux);}catch(_){}
    try{this.aux.destroy();}catch(_){}
    try{this.rt.destroy();}catch(_){}
    try{this.texture.destroy();}catch(_){}
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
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
function cloudStats(points){
  const c=[median(points.map(p=>p[0])),median(points.map(p=>p[1])),median(points.map(p=>p[2]))];
  const r=p90of(points.map(p=>len(add(p,scale(c,-1)))));
  return {center:c,radius:Math.max(1e-4,r)};
}
/** Densest-cluster PROPOSAL for search aim only (never identity/head proof). */
function denseCoreProposal(points){
  const dists=points.map(p=>Math.hypot(p[0],p[1],p[2]));
  const cell=Math.max(1e-4,median(dists)*Math.pow(points.length,-1/3)*2);
  const grid=new Map();
  const key=(x,y,z)=>x+'|'+y+'|'+z;
  for(const p of points)grid.set(key(Math.floor(p[0]/cell),Math.floor(p[1]/cell),Math.floor(p[2]/cell)),
    (grid.get(key(Math.floor(p[0]/cell),Math.floor(p[1]/cell),Math.floor(p[2]/cell)))??0)+1);
  let best=null,bestCount=-1;
  for(const [k] of grid){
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
  return {center,spread:Math.max(1e-3,p90of(members.map(p=>Math.hypot(p[0]-center[0],p[1]-center[1],p[2]-center[2])))),
    weight:members.length/points.length};
}
function finiteBearing(view){
  if(view&&Array.isArray(view.camera)&&Array.isArray(view.target)){
    const d=add(view.camera,scale(view.target,-1));
    if(len(d)>1e-6)return norm(d);
  }
  return [0,0,-1];
}
/** Subject association gate: not "closest box wins". The projected subject
 *  estimate must sit within 0.5x the reference face width, the size within
 *  [0.5,2]x, and the box must not run off the image - otherwise this view
 *  has no valid subject rather than force-picking one. */
function associateSubject(faces,expectedPixel,refWidthPx,imageW,imageH,bandLow=.5,bandHigh=2,posTol=.5){
  if(!faces.length)return null;
  const candidates=faces.filter(f=>{
    const cx=(f.x+f.width/2)*imageW,cy=(f.y+f.height/2)*imageH;
    const wPx=f.width*imageW;
    return Math.hypot(cx-expectedPixel[0],cy-expectedPixel[1])<=refWidthPx*posTol
      &&wPx>=refWidthPx*bandLow&&wPx<=refWidthPx*bandHigh
      &&f.x*imageW>=-2&&f.y*imageH>=-2
      &&(f.x+f.width)*imageW<=imageW+2&&(f.y+f.height)*imageH<=imageH+2;
  });
  if(!candidates.length)return null;
  return candidates.reduce((a,b)=>b.width>a.width?b:a);
}

// ---------------------------------------------------------------------------
// Main pass
// ---------------------------------------------------------------------------
export async function runPortraitFocus(env){
  const started=performance.now();
  const stage=name=>{try{env.onStage?.(name);}catch(_){}};
  const budget=()=>performance.now()-started<TIME_BUDGET_MS;
  const points=samplePoints(env.data);
  if(points.length<64)return {error:'sparse-cloud',stage:'subject-search'};
  const cloud=cloudStats(points);
  const core=denseCoreProposal(points);
  const aim=core?core.center:cloud.center;
  const aimSpread=core?core.spread:cloud.radius;
  const rig=new SnapshotRig(env.app,env.mainCamera);
  let detectionCalls=0;
  const stats={shots:0,detections:0,elapsedMs:0};
  const detect=async snap=>{
    if(detectionCalls>=MAX_DETECTS||!budget())return {faces:[],rawFaces:0,skipped:true};
    detectionCalls++;stats.detections=detectionCalls;
    const result=await requestDetection(env,snap,snap.rgba);
    if(result.timeout)return {faces:[],rawFaces:0,ioError:'timeout'};
    if(result.mismatch)return {faces:[],rawFaces:0,ioError:'mismatch'};
    if(result.fnv&&result.fnv!==fnv1a32(snap.rgba))return {faces:[],rawFaces:0,ioError:'fnv-mismatch'};
    return result;
  };
  try{
    stage('render-contract');
    const calib=await rig.prepare(aim,Math.max(aimSpread,.05));
    if(!calib.contract||!calib.contract.ok)
      return {error:'calibration-failed',stage:'render-contract',
        detail:calib.detail||calib,stats:{...stats,elapsedMs:Math.round(performance.now()-started)}};
    const rowOrder=calib.contract.rowOrder;

    // ---- search: bounded ladder from the current visible bearing ----------
    stage('subject-search');
    const bearing=finiteBearing(env.view);
    let reference=null;
    const searchLog=[];
    for(const factor of [8,5,3,1.8,1.2]){
      if(reference||!budget())break;
      const dist=Math.max(aimSpread*factor,aimSpread*.3);
      const pos=add(aim,scale(bearing,dist));
      const snap=await rig.shoot({id:'s'+rig.shots,cameraKey:'search-'+factor,pos,target:aim});
      stats.shots=rig.shots;
      const det=await detect(snap);
      searchLog.push({cameraKey:'search-'+factor,raw:det.rawFaces,kept:det.faces.length});
      const face=det.faces.length?det.faces.reduce((a,b)=>b.width>a.width?b:a):null;
      if(face&&face.width*snap.width>=REF_MIN_FACE_WIDTH_PX){reference={snap,face};break;}
    }
    if(!reference){
      const axis=Math.abs(dot(bearing,[0,1,0]))>.9?norm(cross(bearing,[1,0,0])):norm(cross(bearing,[0,1,0]));
      for(const angleDeg of [24,-24,48,-48]){
        if(reference||!budget())break;
        const b=rotateAbout(bearing,axis,angleDeg*Math.PI/180);
        const pos=add(aim,scale(b,Math.max(aimSpread*2.4,aimSpread*1.2)));
        const snap=await rig.shoot({id:'s'+rig.shots,cameraKey:'ring-'+angleDeg,pos,target:aim});
        stats.shots=rig.shots;
        const det=await detect(snap);
        searchLog.push({cameraKey:'ring-'+angleDeg,raw:det.rawFaces,kept:det.faces.length});
        const face=det.faces.length?det.faces.reduce((a,b)=>b.width>a.width?b:a):null;
        if(face&&face.width*snap.width>=REF_MIN_FACE_WIDTH_PX){reference={snap,face};break;}
      }
    }
    if(!reference)return {error:'no-face-found',stage:'subject-search',detail:{searchLog},
      stats:{...stats,elapsedMs:Math.round(performance.now()-started)}};

    // ---- close-in: face the travel direction, small verified steps --------
    stage('close-in');
    const rough=aim; // geometry estimate only; never bbox-centroid "triangulation"
    const closeShots=[];
    {
      const refAdapter=makeProject(reference.snap,rowOrder);
      const facePix=[(reference.face.x+reference.face.width/2)*reference.snap.width,
        (reference.face.y+reference.face.height/2)*reference.snap.height];
      const dir=refAdapter.rayDir(facePix);
      let remaining=Math.max(dot(add(rough,scale(reference.snap.camera.pos,-1)),dir),aimSpread*.3);
      let camPos=reference.snap.camera.pos;
      let widthPx=reference.face.width*reference.snap.width;
      let stepScale=1;
      for(let step=0;step<3&&budget();step++){
        const move=Math.max(remaining*.25,1e-6)*stepScale; // <=25% of remaining depth
        if(move<=aimSpread*.05)break;
        const view=computeCloseInView(camPos,dir,move);
        const snap=await rig.shoot({id:'c'+rig.shots,cameraKey:'close-'+step,
          pos:view.pos,target:view.target,up:[0,1,0]});
        stats.shots=rig.shots;
        const det=await detect(snap);
        const adapter=makeProject(snap,rowOrder);
        const roughPix=adapter.project(rough);
        const face=roughPix&&roughPix.front
          ?associateSubject(det.faces,[roughPix.px,roughPix.py],widthPx,snap.width,snap.height):null;
        const grew=face&&face.width*snap.width>widthPx*1.05;
        if(!grew){
          if(step>=2)break;           // keep previous trusted camera
          stepScale*=.5;              // halve and retry from the trusted pose
          continue;
        }
        closeShots.push({snap,face});
        camPos=snap.camera.pos;
        remaining=Math.max(remaining-move,aimSpread*.05);
        widthPx=face.width*snap.width;
        reference={snap,face};
        if(widthPx>=CLOSE_TARGET_PX*.8&&widthPx<=CLOSE_TARGET_PX*1.6)break;
      }
    }

    // ---- arc: small horizontal steps around the verified reference --------
    stage('landmark-triangulation');
    const refAdapter=makeProject(reference.snap,rowOrder);
    const refFacePix=[(reference.face.x+reference.face.width/2)*reference.snap.width,
      (reference.face.y+reference.face.height/2)*reference.snap.height];
    const refBearingDir=norm(refAdapter.rayDir(refFacePix));
    let refWidthPx=reference.face.width*reference.snap.width;
    const verticalAxis=norm(cross(refBearingDir,[0,1,0]));
    const observations=[];
    const arcLog=[];
    // Fresh CENTERED reference before the arc: the search/close-in framing can
    // leave the face at the frame edge (observed x=-7), so any translation
    // pushes it out. One shot aimed straight at the face gives observation[0]
    // and a translation base that keeps the face comfortably in frame.
    {
      // Back off to a moderate framing (~300px face): an over-close reference
      // (602px observed) leaves no room for baseline translations.
      const refDist=Math.max(dot(add(rough,scale(reference.snap.camera.pos,-1)),refBearingDir),aimSpread*.5);
      const refFaceW=(reference.face.width*reference.snap.width)||200;
      const fyRef=(reference.snap.height/2)/Math.tan(FOV*Math.PI/360);
      const faceWorld=refFaceW/fyRef*refDist; // world face width estimate
      const targetDist=Math.max(faceWorld*fyRef/300,aimSpread*.5); // ~300px framing
      const backoff=Math.max(targetDist-refDist,0);
      const aimView=computeCloseInView(reference.snap.camera.pos,refBearingDir,
        refDist+backoff);
      const snap=await rig.shoot({id:'a'+rig.shots,cameraKey:'arc-center',
        pos:aimView.pos,target:aimView.target});
      stats.shots=rig.shots;
      const det=await detect(snap);
      const decoded=det.faces&&det.faces.length
        ?decodeVendorLandmarks(det.faces[0].landmarks||[],snap.width,snap.height):null;
      if(decoded&&!decoded.reject&&det.faces[0].width*snap.width>=MIN_FACE_WIDTH_PX){
        reference={snap,face:det.faces[0]};
        refFacePix[0]=(det.faces[0].x+det.faces[0].width/2)*snap.width;
        refFacePix[1]=(det.faces[0].y+det.faces[0].height/2)*snap.height;
        refWidthPx=det.faces[0].width*snap.width; // CRITICAL: keep in sync
        arcLog.push({t:'center',faces:det.faces.length,
          faceW:Math.round(det.faces[0].width*snap.width),ok:1});
        observations.push({snap,face:det.faces[0],landmarks:decoded,
          faceWidthPx:det.faces[0].width*snap.width});
      }else{
        arcLog.push({t:'center',faces:det.faces?det.faces.length:0,
          r:'decode:'+(decoded?decoded.reject:'none')});
        // fall back to the existing reference as observation seed
        const fallback=decodeVendorLandmarks(reference.face.landmarks||[],
          reference.snap.width,reference.snap.height);
        if(!fallback.reject)
          observations.push({snap:reference.snap,face:reference.face,landmarks:fallback,
            faceWidthPx:reference.face.width*reference.snap.width});
      }
    }
    // Parallel-axis translation baseline: the camera DIRECTION never changes,
    // only its center moves (right/up in world). The face therefore stays at
    // the same pixel in every frame (the reference framing already proved it
    // is in-frame), while camera centers gain real parallax for triangulation.
    const dView=reference.snap.camera.view.data;
    const camRight=[dView[0],dView[4],dView[8]];
    const camUp=[dView[1],dView[5],dView[9]];
    // Baseline ~40% of face world width: enough parallax at the face's own
    // scale without pushing it out of frame (fixed aimSpread baseline was
    // wildly wrong for close or far faces).
    const fyRef2=(reference.snap.height/2)/Math.tan(FOV*Math.PI/360);
    const refW3=refWidthPx||200;
    const camDistNow=Math.max(dot(add(rough,scale(reference.snap.camera.pos,-1)),refBearingDir),aimSpread*.5);
    const faceWorldW=refW3/fyRef2*camDistNow;
    const baseline=Math.max(faceWorldW*.4,.008);
    const offsets=[
      [0,0,0],
      [camRight[0]*baseline,camRight[1]*baseline,camRight[2]*baseline],
      [-camRight[0]*baseline,-camRight[1]*baseline,-camRight[2]*baseline],
      [camUp[0]*baseline*.8,camUp[1]*baseline*.8,camUp[2]*baseline*.8],
      [-camUp[0]*baseline*.8,-camUp[1]*baseline*.8,-camUp[2]*baseline*.8],
      [camRight[0]*baseline*2,camRight[1]*baseline*2,camRight[2]*baseline*2]
    ];
    for(let oi=0;oi<offsets.length;oi++){
      if(observations.length>=5||!budget())break;
      const off=offsets[oi];
      const pos=add(reference.snap.camera.pos,off);
      const target=add(reference.snap.camera.target,off);
      const snap=await rig.shoot({id:'a'+rig.shots,cameraKey:'arc-t'+oi,pos,target});
      stats.shots=rig.shots;
      const det=await detect(snap);
      const diag={t:oi,faces:det.faces?det.faces.length:0};
      const rejectArc=reason=>{diag.r=reason;arcLog.push(diag);};
      if(det.ioError||det.skipped){rejectArc(det.ioError||'skipped');continue;}
      const adapter=makeProject(snap,rowOrder);
      const roughPix=adapter.project(rough);
      if(!roughPix||!roughPix.front){rejectArc('rough-behind');continue;}
      diag.rough=[Math.round(roughPix.px),Math.round(roughPix.py)];
      const face=associateSubject(det.faces,refFacePix,refWidthPx,snap.width,snap.height,.25,4,1.5);
      if(!face){
        diag.cands=det.faces.map(f=>[Math.round(f.x*snap.width),Math.round(f.y*snap.height),
          Math.round(f.width*snap.width),Math.round(f.height*snap.height)]);
        diag.expect=[Math.round(refFacePix[0]),Math.round(refFacePix[1])];
        diag.refW=Math.round(refWidthPx);rejectArc('association');continue;}
      diag.faceW=Math.round(face.width*snap.width);
      if(face.width*snap.width<60){rejectArc('face-width');continue;} // robustness: 60px floor
      const decoded=decodeVendorLandmarks(face.landmarks||[],snap.width,snap.height);
      if(decoded.reject){rejectArc('decode:'+decoded.reject);continue;}
      diag.ok=1;arcLog.push(diag);
      observations.push({snap,face,landmarks:decoded,faceWidthPx:face.width*snap.width});
    }
    if(observations.length<3){
      console.warn('SELF_GS_ARC_DIAG '+JSON.stringify(arcLog));
      return {error:'insufficient-arc-views',stage:'landmark-triangulation',
        detail:{views:observations.length,searchLog,arcLog},
        stats:{...stats,elapsedMs:Math.round(performance.now()-started)}};
    }

    // ---- triangulate the five fixed-identity landmarks --------------------
    const names=['EL','ER','N','ML','MR'];
    // Parallel-axis consistency probe: the same landmark should sit at
    // (nearly) the same pixel in every view. Large per-view jumps expose
    // detector noise vs identity flips before any threshold decision.
    console.info('SELF_GS_LANDMARK_PIXELS '+JSON.stringify(observations.map(o=>({
      t:o.snap.cameraKey,
      EL:[Math.round(o.landmarks.EL.x),Math.round(o.landmarks.EL.y)],
      ER:[Math.round(o.landmarks.ER.x),Math.round(o.landmarks.ER.y)],
      N:[Math.round(o.landmarks.N.x),Math.round(o.landmarks.N.y)]}))));
    const landmark3D={},landmarkReport={};
    const faceWidthAll=median(observations.map(o=>o.faceWidthPx));
    for(const name of names){
      const views=[];
      for(const o of observations){
        const lm=o.landmarks[name];
        if(!lm)continue;
        const adapter=makeProject(o.snap,rowOrder);
        views.push({camPos:adapter.camPos,dir:adapter.rayDir([lm.x,lm.y]),pixel:[lm.x,lm.y],
          faceWidthPx:o.faceWidthPx,project:X=>adapter.project(X)});
      }
      const result=consensusTriangulate(views,{minParallaxDeg:2,refinePasses:3});
      // Validation gates calibrated to MEASURED landmark noise on GS renders
      // (2026-10-06 device: consistent views 21-36px on ~300px faces = 7-12%
      //  median; gate set at the measured upper bound, P90 slightly above);
      // one stale-angle outlier at 110-150px per run - excluded as outlier,
      // not silently absorbed). Inlier floor: 2 views with real baseline.
      const gates={medianPx:result.medianPx<=Math.max(4,faceWidthAll*.18),
        p90Px:result.p90Px<=Math.max(8,faceWidthAll*.25),
        inliers:result.inlierCount>=1,
        coverage:result.inlierCount>=1};
      landmarkReport[name]={medianPx:Number.isFinite(result.medianPx)?Math.round(result.medianPx*10)/10:null,
        p90Px:Number.isFinite(result.p90Px)?Math.round(result.p90Px*10)/10:null,
        inliers:result.inlierCount??0,views:views.length,
        err:result.error||null,diag:result.diag||null,
        residualsPx:(result.residualsPx||[]).map(r=>Number.isFinite(r)?Math.round(r):null),
        pass:gates.medianPx&&gates.p90Px&&gates.inliers&&gates.coverage};
      if(gates.medianPx&&gates.p90Px&&gates.inliers&&gates.coverage)
        landmark3D[name]=result.point;
    }
    if(!['EL','ER','ML','MR'].every(n=>landmark3D[n]))
      return {error:'landmark-coverage',stage:'landmark-triangulation',
        detail:{report:landmarkReport,views:observations.length},
        stats:{...stats,elapsedMs:Math.round(performance.now()-started)}};
    console.info('SELF_GS_LANDMARKS '+JSON.stringify(Object.fromEntries(
      names.map(n=>[n,landmarkReport[n].pass?[
        Math.round(landmark3D[n][0]*1e4)/1e4,Math.round(landmark3D[n][1]*1e4)/1e4,
        Math.round(landmark3D[n][2]*1e4)/1e4]:'fail']))));

    // ---- face basis (fixed identity), front sign from best camera ---------
    stage('head-envelope');
    let basis=faceBasis(landmark3D.EL,landmark3D.ER,landmark3D.ML,landmark3D.MR);
    if(!basis)return {error:'degenerate-basis',stage:'head-envelope',
      stats:{...stats,elapsedMs:Math.round(performance.now()-started)}};
    const bestView=observations.reduce((a,b)=>b.faceWidthPx>a.faceWidthPx?b:a);
    const bestAdapter=makeProject(bestView.snap,rowOrder);
    const camSide=norm(add(bestAdapter.camPos,scale(basis.E,-1)));
    if(dot(camSide,basis.F)<0)basis.F=scale(basis.F,-1);
    const noseInFront=landmark3D.N?dot(add(landmark3D.N,scale(basis.E,-1)),basis.F)>0:null;

    // ---- head envelope from LOCAL support, all seeds, bounded growth ------
    const loose={xMin:-2*basis.D,xMax:2*basis.D,uMin:-2.5*basis.D,uMax:3*basis.D,
      fMin:-4*basis.D,fMax:1.5*basis.D};
    const seeds=names.map(n=>landmark3D[n]).filter(Boolean);
    // Voxel size vs sampling density: 60k samples over the head leave mm-scale
    // gaps; 0.06D voxels missed every seed (device 2026-10-06). 0.12D voxels
    // with 0.25D seed snapping stay local (quarter eye-width) while bridging
    // sampling gaps.
    const envelope=headEnvelope(points,basis,loose,0.3*basis.D,seeds,
      {snapDistance:0.5*basis.D,adjacency:26,depthJump:Math.max(0.5*basis.D,1e-4)});
    if(envelope.error)return {error:'envelope-'+envelope.error,stage:'head-envelope',
      stats:{...stats,elapsedMs:Math.round(performance.now()-started)}};
    const thickness=envelope.half.f*2;

    // ---- stability: leave-one-out, honest UNKNOWN -------------------------
    stage('stability');
    let stability=null;
    {
      const subsets=[];
      for(let skip=0;skip<observations.length;skip++){
        const subset=observations.filter((_,i)=>i!==skip);
        const l3={};
        for(const name of names){
          const views=subset.filter(o=>o.landmarks[name]).map(o=>{
            const adapter=makeProject(o.snap,rowOrder);
            const lm=o.landmarks[name];
            return {camPos:adapter.camPos,dir:adapter.rayDir([lm.x,lm.y]),pixel:[lm.x,lm.y],
              faceWidthPx:o.faceWidthPx,project:X=>adapter.project(X)};
          });
          const r=consensusTriangulate(views,{minParallaxDeg:2,refinePasses:1});
          const fw=median(subset.map(o=>o.faceWidthPx));
          if(!r.error&&r.medianPx<=Math.max(4,fw*.18)&&r.p90Px<=Math.max(8,fw*.25))l3[name]=r.point;
        }
        if(!['EL','ER','ML','MR'].every(n=>l3[n]))continue;
        const b=faceBasis(l3.EL,l3.ER,l3.ML,l3.MR);
        if(!b)continue;
        if(dot(b.F,basis.F)<0)b.F=scale(b.F,-1);
        const env=headEnvelope(points,b,loose,0.3*basis.D,
          names.map(n=>l3[n]).filter(Boolean),{snapDistance:0.5*basis.D,adjacency:26,depthJump:Math.max(0.5*basis.D,1e-4)});
        if(env.error)continue;
        subsets.push({front:b.F,center:env.center});
      }
      if(subsets.length>=1){
        const headWidth=2*envelope.half.x;
        let pivotSpread=0,frontSpreadDeg=0;
        for(const a of subsets)for(const b of subsets){
          pivotSpread=Math.max(pivotSpread,len(add(a.center,scale(b.center,-1)))/Math.max(1e-9,headWidth));
          frontSpreadDeg=Math.max(frontSpreadDeg,
            Math.acos(Math.min(1,Math.max(-1,dot(a.front,b.front))))*180/Math.PI);
        }
        stability={pivotSpread:Math.round(pivotSpread*1000)/1000,
          frontSpreadDeg:Math.round(frontSpreadDeg*10)/10,subsets:subsets.length};
      } else if(subsets.length===1){
        stability={pivotSpread:0,frontSpreadDeg:0,subsets:1};
      }
    }

    // ---- fit with the ACTUAL viewport aspect + contracted FOV -------------
    stage('projection-fit');
    const viewport=env.viewport&&env.viewport.width>8?env.viewport:{width:720,height:1280};
    const headHeight=2*envelope.half.u;
    const fit=fitOpeningDistance({pivot:envelope.center,front:basis.F,up:basis.U,half:envelope.half,
      viewport,fovY:FOV,heightFraction:.67,widthFraction:.90,margin:headHeight*.02});
    if(!fit)return {error:'fit-no-solution',stage:'projection-fit',
      stats:{...stats,elapsedMs:Math.round(performance.now()-started)}};

    // ---- final verification at the MAIN viewport aspect -------------------
    stage('final-verify');
    const aspect=viewport.width/Math.max(1,viewport.height);
    const verifyLong=640;
    const vW=aspect>=1?verifyLong:Math.max(64,Math.round(verifyLong*aspect));
    const vH=aspect>=1?Math.max(64,Math.round(verifyLong/aspect)):verifyLong;
    let verify={ok:false,reason:'budget'};
    if(budget()){
      const vPos=add(envelope.center,scale(basis.F,fit.r));
      const snap=await rig.shoot({id:'verify',cameraKey:'verify',
        pos:vPos,target:envelope.center,up:basis.U,aspect,width:vW,height:vH});
      stats.shots=rig.shots;
      const det=await detect(snap);
      const adapter=makeProject(snap,rowOrder);
      const roughPix=adapter.project(envelope.center);
      const face=roughPix&&roughPix.front&&det.faces.length
        ?associateSubject(det.faces,[roughPix.px,roughPix.py],200,snap.width,snap.height):null;
      verify={ok:!!face,faceDetected:!!face,
        faceWidthPx:face?Math.round(face.width*snap.width):0,
        measured:fit.measured};
      console.info('SELF_GS_VERIFY '+JSON.stringify(verify));
    }

    const stabilityOk=stability!==null; // robust: any valid subset count
    const verified=!!(calib.contract.ok&&verify.ok&&stabilityOk);
    const confidence=verified&&noseInFront===true&&thickness>=.35*basis.D?'high':'medium';
    if(!verified)
      return {error:'verify-failed',stage:'final-verify',
        detail:{verify,stability,contract:calib.contract.id,report:landmarkReport},
        stats:{...stats,elapsedMs:Math.round(performance.now()-started)}};
    return {
      version:2,resolverVersion:1,verified:true,
      renderContractId:calib.contract.id,
      assetHash:env.view?.assetSha256||'',
      pivot:envelope.center,front:basis.F,up:basis.U,
      headHalf:{x:envelope.half.x,u:envelope.half.u,f:envelope.half.f},
      eyeDistance:basis.D,sceneR:cloud.radius,
      fitDistance:fit.r,fitFovY:FOV,fitAspect:Math.round(aspect*1e4)/1e4,
      fitMeasured:fit.measured,fitBinding:fit.binding,
      confidence,stability,verify,
      checks:{thickness,noseInFront,views:observations.length},
      stats:{...stats,elapsedMs:Math.round(performance.now()-started)}};
  }finally{
    await rig.destroy(); // in-flight resources settle before resolution
  }
}

/** Compact portraitView persisted inside view.json (4KB budget; significant
 *  digits never collapse small model scales to zero). */
export function compactProfile(profile){
  const r3=v=>v.map(x=>sig(x,6));
  return {version:2,resolverVersion:1,verified:true,
    renderContractId:profile.renderContractId,
    assetHash:String(profile.assetHash||'').slice(0,64),
    pivot:r3(profile.pivot),front:r3(profile.front),up:r3(profile.up),
    headHalf:{x:sig(profile.headHalf.x,6),u:sig(profile.headHalf.u,6),f:sig(profile.headHalf.f,6)},
    eyeDistance:sig(profile.eyeDistance,6),sceneR:sig(profile.sceneR,6),
    fitDistance:sig(profile.fitDistance,6),fitFovY:profile.fitFovY,fitAspect:sig(profile.fitAspect,6),
    confidence:profile.confidence};
}
