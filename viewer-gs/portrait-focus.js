// Portrait localization INSIDE the render coordinates of the loaded PLY.
// Render-contract era: every pixel<->ray fact is anchored by an on-device
// marker calibration against the ACTUAL camera/RT/readback chain, landmark
// identity comes from the vendor's fixed point order (never re-sorted), and
// quality gates reject views instead of relabelling them. The main camera is
// never disabled and the aux camera only renders for a scheduled shot, so the
// user's canvas keeps drawing normally (no entry flicker).
import { Texture, RenderTarget, PIXELFORMAT_RGBA8, ASPECT_MANUAL, Entity, Color, StandardMaterial, Layer } from 'playcanvas';
import { resolveModelPortrait } from './portrait-model-resolver.js';
import {
  norm,
  ROW_ORDER_TOP_DOWN,ROW_ORDER_BOTTOM_UP,
  sig
} from './portrait-camera-math.js';

const FACE_SIZE=720;               // square face snapshots
const FOV=60;                      // vertical FOV contract for the whole feature
const MAX_SHOTS=9; // at most eight model checks plus one marker pass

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
    rowOrder:'top-down',layout:'corevision-5:v1:left-eye,right-eye,nose,left-mouth,right-mouth'};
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
    detectionError:payload.detectionError,
    faces:Array.isArray(payload.faces)?payload.faces:[],
    rawFaces:Number.isFinite(payload.rawFaces)?payload.rawFaces:0,
    peakScore:Number.isFinite(payload.peakScore)?payload.peakScore:0,
    layoutId:payload.layoutId===id.layout?payload.layoutId:'',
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
export function makeProject(snap,rowOrder){
  const d=snap.camera.view.data; // column-major Mat4 recorded post-render
  const cx=snap.camera.K?.[2]??snap.width/2,cy=snap.camera.K?.[3]??snap.height/2;
  const fy=snap.camera.K?.[1]??(snap.height/2)/Math.tan(snap.camera.fovY*Math.PI/360);
  const fx=snap.camera.K?.[0]??fy;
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
      const px=cx+c[0]/depth*fx;
      const py=topDown?cy-c[1]/depth*fy:cy+c[1]/depth*fy;
      if(!Number.isFinite(px)||!Number.isFinite(py))return {front:false};
      return {px,py,front:true};
    },
    rayDir(pixel){
      const sx=(pixel[0]-cx)/fx,sy=topDown?-(pixel[1]-cy)/fy:(pixel[1]-cy)/fy;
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
export class SnapshotRig{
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
      const cleanup=()=>{clearTimeout(timer);this.app.scene.off('postrender',handler);};
      const handler=camera=>{
        if(camera!==this.aux.camera)return;
        // Pinned 2.22.4 adapter: unified rendering owns separate managers for
        // each camera. A pass alone is insufficient while its CPU sort is live.
        const data=this.app.renderer.gsplatDirector?.camerasMap.get(camera.camera);
        if(data&&[...data.layersMap.values()].some(layer=>{
          const manager=layer.gsplatManager;
          return manager?.cpuSorter&&(manager.cpuSorter.jobsInFlight>0||manager.cpuSorter.pendingSorted);
        })){queueMicrotask(()=>{this.app.renderNextFrame=true;});return;}
        if(--remaining>0){queueMicrotask(()=>{this.app.renderNextFrame=true;});return;}
        cleanup();resolve(this.frameId);
      };
      const timer=setTimeout(()=>{cleanup();reject(new Error('SHOT_NOT_RENDERED'));},timeoutMs);
      this.app.scene.on('postrender',handler);
      this.app.renderNextFrame=true;
    });
  }
  async shoot({id,cameraKey,pos,target,up=[0,1,0],aspect=1,width=FACE_SIZE,height=FACE_SIZE,K=null}){
    if(this._destroyed)throw new Error('rig-destroyed');
    this.shots++;
    if(this.shots>MAX_SHOTS)throw new Error('shot-budget');
    this._ensureSize(width,height);
    this.aux.camera.aspectRatio=aspect;
    this.aux.camera.calculateProjection=K?m=>{const d=m.data,n=this.aux.camera.nearClip,f=this.aux.camera.farClip;d.fill(0);
      d[0]=2*K[0]/width;d[5]=2*K[1]/height;d[8]=1-2*K[2]/width;d[9]=2*K[3]/height-1;
      d[10]=-(f+n)/(f-n);d[11]=-1;d[14]=-2*f*n/(f-n);}:null;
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
          fovY:this.aux.camera.fov,aspect,K}};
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
      const camPos=[center[0]+span*.4,center[1]+span*.3,center[2]+span*3.2];
      const snap=await this.shoot({id:'calib',cameraKey:'calib',pos:camPos,target:center,up:[.12,1,.04]});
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
    // Let the locked renderer retire the disabled camera's per-camera GS
    // manager before removing CameraComponent. CPU sort callbacks can still
    // reference its node while the previous layer composition is alive.
    await new Promise(resolve=>{
      const completed=()=>{clearTimeout(timer);this.app.off('frameend',completed);queueMicrotask(resolve);};
      const timer=setTimeout(()=>{this.app.off('frameend',completed);resolve();},1200);
      this.app.on('frameend',completed);queueMicrotask(()=>{this.app.renderNextFrame=true;});
    });
    try{this.app.root.removeChild(this.aux);}catch(_){}
    try{this.aux.destroy();}catch(_){}
    try{this.rt.destroy();}catch(_){}
    try{this.texture.destroy();}catch(_){}
  }
}

// One production entry; old assets without a verified source-camera contract
// use the bounded model-space fallback and the same profile/application path.
export async function runPortraitFocus(env){
  return resolveModelPortrait(env,{SnapshotRig,requestDetection,fnv1a32,makeProject});
}

/** Compact portraitView persisted inside view.json (4KB budget; significant
 *  digits never collapse small model scales to zero). */
export function compactProfile(profile){
  const r3=v=>v.map(x=>sig(x,6));
    return {version:2,resolverVersion:2,verified:profile.verified===true,pitchLimited:profile.pitchLimited===true,
      configHash:profile.configHash,modelTransformHash:profile.modelTransformHash,attemptVersion:profile.attemptVersion,
    cameraContractId:profile.cameraContractId,sourceKind:profile.sourceKind,
    framingSource:profile.framingSource,createdAt:Date.now(),
    inputVersion:profile.inputVersion,referenceFrameKey:profile.referenceFrameKey,
    refinedCameraKey:profile.refinedCameraKey,adapterVersion:profile.adapterVersion,
    fitMeasured:profile.fitMeasured,
    visibilityEvidence:profile.visibilityEvidence,
    cameraPosition:r3(profile.pivot.map((x,i)=>x+profile.front[i]*profile.fitDistance)),
    renderContractId:profile.renderContractId,
    assetHash:String(profile.assetHash||'').slice(0,64),
    pivot:r3(profile.pivot),front:r3(profile.front),up:r3(profile.up),
    headHalf:{x:sig(profile.headHalf.x,6),u:sig(profile.headHalf.u,6),f:sig(profile.headHalf.f,6)},
    eyeDistance:sig(profile.eyeDistance,6),sceneR:sig(profile.sceneR,6),
    fitDistance:sig(profile.fitDistance,6),fitFovY:profile.fitFovY,fitAspect:sig(profile.fitAspect,6),
    confidence:profile.confidence};
}
