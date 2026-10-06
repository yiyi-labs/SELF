import { add,scale,norm,cross,dot,len } from './portrait-camera-math.js';
import { PORTRAIT_CONFIG,usableObservation,fitStaticLandmarks,localFaceGeometry,localVerticalArc,facePatchEvidence } from './portrait-localization.js';
import { sourceCamera,SOURCE_CAMERA_ADAPTER } from './portrait-source-camera.js';
const rotate=(v,axis,t)=>add(add(scale(v,Math.cos(t)),scale(cross(axis,v),Math.sin(t))),scale(axis,dot(axis,v)*(1-Math.cos(t))));

/** Old-asset fallback only. No source exposure or refined-camera relation is
 * asserted. Three bounded model directions, static fitting, independent view,
 * local PLY support and one close verification share the sole profile path. */
export async function resolveModelPortrait(env,{SnapshotRig,requestDetection,fnv1a32,makeProject}) {
  const started=performance.now(),rig=new SnapshotRig(env.app,env.mainCamera),evidence={references:[],triangulation:null,geometry:null,verify:null};
  let detects=0,contract=null;
  const available=()=>performance.now()-started<8000&&detects<8;
  const observe=async(options)=>{
    if(!available())throw new Error('PORTRAIT_BUDGET');
    const snap=await rig.shoot(options);
    if(!available())throw new Error('PORTRAIT_BUDGET');
    detects++;
    const det=await requestDetection(env,snap,snap.rgba);
    if(det.detectionError)throw new Error(det.detectionError);
    if(det.timeout)throw new Error('DETECTION_TIMEOUT');
    if(det.fnv!==fnv1a32(snap.rgba)||!det.layoutId)throw new Error('SNAPSHOT_IDENTITY_MISMATCH');
    if(det.faces?.length!==1)return {snap,face:null};
    return {snap,face:det.faces[0],adapter:makeProject(snap,contract.rowOrder)};
  };
  try {
    if(!/^[a-f0-9]{64}$/.test(env.view.assetSha256||''))return {error:'ASSET_IDENTITY_UNKNOWN'};
    const center=env.view.target.slice(),up=norm(env.view.up),savedOffset=add(env.view.camera,scale(center,-1));
    const horizontal=add(savedOffset,scale(up,-dot(savedOffset,up)));
    if(len(horizontal)<1e-7)return {error:'HORIZONTAL_REFERENCE_UNKNOWN'};
    const front=norm(horizontal);
    const savedRange=len(add(env.view.camera,scale(center,-1)));
    // A bounded observation orbit around the saved target; this is a search
    // radius, never a claim about face/head position or anatomical depth.
    const r=savedRange*.25;
    const calibrated=await rig.prepare(center,Math.max(r*.08,1e-3));
    contract=calibrated.contract;
    if(!contract?.ok)return {error:'CAMERA_CONTRACT_UNKNOWN'};
    let reference=null,sourceBinding=null;
    const sources=env.view.portraitSources;
    if(sources?.assetHash===env.view.assetSha256&&sources.selected?.length){
      for(const item of sources.selected.slice(0,3)){
        if(detects>=3)break;
        const camera=sourceCamera(item,sources.assetHash);
        const source=await observe({...camera,id:env.focusRunId+'-source-'+camera.refinedIndex,cameraKey:camera.frameKey});
        const errors=source.face?.landmarks?.map((p,i)=>Math.hypot(p.x*source.snap.width-camera.expectedPoints[i][0],p.y*source.snap.height-camera.expectedPoints[i][1]));
        evidence.references.push({source:camera.frameKey,errors});
        if(!errors||errors.length!==5||errors.some(e=>e>Math.max(6,camera.faceWidth*.05)))continue;
        const level=norm([camera.forward[0],0,camera.forward[2]]);
        const o=await observe({...camera,up:[0,1,0],target:add(camera.pos,level),
          id:env.focusRunId+'-source-level',cameraKey:camera.frameKey+'-level'});
        evidence.references.push({sourceLevel:camera.frameKey,face:o.face});
        if(o.face&&usableObservation(o.face,o.snap.width,o.snap.height,{navigationReference:true})){
          reference=o;sourceBinding={inputVersion:env.view.portraitInputVersion,referenceFrameKey:camera.frameKey,
            refinedCameraKey:String(camera.refinedIndex),adapterVersion:SOURCE_CAMERA_ADAPTER};break;
        }
      }
      if(!reference)return {error:'SOURCE_PLY_OR_LEVEL_VIEW_UNVERIFIED'};
    }
    const candidates=[120,240,0];
    for(let i=0;!reference&&i<candidates.length;i++) {
      const angle=candidates[i];
      if(!available()||detects>2)break;
      const direction=rotate(front,up,angle*Math.PI/180);
      const o=await observe({id:env.focusRunId+'-reference-'+angle,cameraKey:'model-orbit-'+angle,
        pos:add(center,scale(direction,r)),target:center,up,width:1280,height:1280});
      evidence.references.push({angle,faces:o.face?1:0,face:o.face,pose:o.face?{yaw:o.face.yaw,pitch:o.face.pitch,roll:o.face.roll,block:o.face.block}:null});
      if(o.face&&usableObservation(o.face,o.snap.width,o.snap.height)){reference=o;break;}
      if(o.face&&Math.abs(o.face.yaw)<=35&&Math.abs(o.face.pitch)<=10&&detects<3){
        // A detected near-front candidate gets two bounded neighbouring checks,
        // replacing the remaining coarse directions; no vendor Euler is used
        // as a world rotation and the native frontal gate stays unchanged.
        const step=Math.abs(o.face.yaw)<=22?10:20;
        const options=step===10?[angle+10,angle-10]:[angle-step,angle+step];
        candidates.splice(i+1,candidates.length,...options.slice(0,3-detects));
      }
    }
    if(!reference)return {error:'VIEW_QUALITY_LIMITED'};
    const aim=reference.snap.camera.target,levelForward=norm(add(aim,scale(reference.snap.camera.pos,-1))),right=norm(cross(levelForward,up)),base=r*.055;
    const observations=[reference];
    for(const offset of [base,-base,base*1.5]) {
      // Reserve the last detection for the actual close-view verification.
      if(detects>=7||!available())return {error:'PORTRAIT_BUDGET'};
      const delta=scale(right,offset);
      const o=await observe({id:env.focusRunId+'-static-'+observations.length,cameraKey:'static-'+offset,
        pos:add(reference.snap.camera.pos,delta),target:add(aim,delta),up,width:1280,height:1280});
      if(!o.face||!usableObservation(o.face,o.snap.width,o.snap.height,{staticView:true,navigationReference:!!sourceBinding}))return {error:'STATIC_SUBJECT_UNKNOWN'};
      observations.push(o);
    }
    const triangulation=fitStaticLandmarks(observations);
    evidence.triangulation=triangulation;
    if(triangulation.error)return triangulation;
    let geometry=localFaceGeometry(triangulation.points,reference,env.data,env.viewport,{preserveSourceHeight:!!sourceBinding});
    evidence.geometry=geometry;
    if(geometry.error)return geometry;
    const aspect=env.viewport.width/env.viewport.height;
    const width=Math.round(1280*Math.min(1,aspect)),height=Math.round(1280/Math.max(1,aspect));
    const verifyView=g=>observe({id:env.focusRunId+'-verify-'+detects,cameraKey:'final-face-only',
      pos:add(g.pivot,scale(g.front,g.fitDistance)),target:g.pivot,up:g.up,aspect,width,height});
    let final=await verifyView(geometry);
    const assess=o=>{
      if(!o.face||!usableObservation(o.face,width,height,{final:true,pitchFallback:true}))return null;
      const patches=facePatchEvidence(o.snap,o.face);
      const errors=triangulation.points.map((p,i)=>{
        const q=o.adapter.project(p),landmark=o.face.landmarks[i];
        return q.front?Math.hypot(q.px-landmark.x*width,q.py-landmark.y*height):Infinity;
      });
      const tolerance=Math.max(4,o.face.width*width*.03);
      const complete=o.face.x>.03&&o.face.y>.03&&o.face.x+o.face.width<.97&&o.face.y+o.face.height<.97;
      if(!complete||patches.some(p=>!p.pass)||errors.some(e=>e>tolerance))return null;
      return {patches,errors,tolerance,complete,pose:{yaw:o.face.yaw,pitch:o.face.pitch,roll:o.face.roll,block:o.face.block}};
    };
    let best=null;
    const retain=()=>{const check=assess(final);if(check&&(!best||Math.abs(final.face.pitch)<Math.abs(best.final.face.pitch)))
      best={geometry,final,check};};
    retain();
    // At most one reference-local alternate: the independently triangulated
    // nose height, with a new FOV fit. No vendor Euler -> world rotation,
    // fixed distance, camera tilt or scene search. The same final gate applies.
    if(sourceBinding&&final.face&&!usableObservation(final.face,width,height,{final:true})&&
       usableObservation(final.face,width,height,{navigationReference:true})&&available()){
      const alternate=localFaceGeometry(triangulation.points,reference,env.data,env.viewport,{useNoseHeight:true});
      if(!alternate.error&&len(add(alternate.pivot,scale(geometry.pivot,-1)))>geometry.eyeDistance*.05){
        evidence.firstVerify={face:final.face,geometry};
        geometry=alternate;evidence.geometry=geometry;
        try{final=await verifyView(geometry);retain();}catch(error){evidence.adjustmentError=String(error);}
      }
    }
    if(final.face&&Math.abs(final.face.pitch)>10&&
       usableObservation(final.face,width,height,{navigationReference:true})&&available()){
      const arc=localVerticalArc(geometry,triangulation.points,env.viewport);
      if(arc){
        evidence.beforeArc={face:final.face,geometry};geometry=arc;evidence.geometry=geometry;
        try{final=await verifyView(geometry);retain();}catch(error){evidence.arcError=String(error);}
      }
    }
    evidence.verify={face:final.face};
    if(!best)return {error:'CLOSE_VIEW_NOT_CONFIRMED'};
    ({geometry,final}=best);evidence.geometry=geometry;evidence.verify=best.check;
    const verified=usableObservation(final.face,width,height,{final:true});
    return {...geometry,verified,pitchLimited:!verified,attemptVersion:env.view.portraitAttemptVersion,resolverVersion:2,configHash:PORTRAIT_CONFIG,
      modelTransformHash:'identity-ply-v1',cameraContractId:contract.id,renderContractId:contract.id,
      ...sourceBinding,assetHash:env.view.assetSha256,sourceKind:sourceBinding?'capture-reference':'model-space-fallback',sceneR:env.view.sceneRadius||savedRange,
      visibilityEvidence:evidence.verify,verify:{ok:true,faceWidthPx:final.face.width*width},
      confidence:verified?'restricted-face-only':'visible-face-pitch-limited',stats:{detects,elapsedMs:Math.round(performance.now()-started)}};
  } catch(error) {return {error:String(error),verified:false};}
  finally {
    if(env.view.portraitDiagnostic)env.send('GS_FOCUS_DIAGNOSTIC',{focusRunId:env.focusRunId,
      text:JSON.stringify({focusRunId:env.focusRunId,assetHash:env.view.assetSha256,evidence,contract,detects,elapsedMs:Math.round(performance.now()-started)})});
    await rig.destroy();env.send('GS_FOCUS_END',{focusRunId:env.focusRunId});
  }
}
