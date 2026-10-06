import { add,scale,norm,cross,dot,len,consensusTriangulate,fitOpeningDistance } from './portrait-camera-math.js';

export const PORTRAIT_CONFIG='source-first-v2-level-face-only-20261006';
const median=v=>v.slice().sort((a,b)=>a-b)[Math.floor(v.length/2)];
const sub=(a,b)=>add(a,scale(b,-1));

// Keep the vendor's fixed identities; never relabel a failed/upside-down face.
export function usableObservation(face,width,height,{final=false,staticView=false,navigationReference=false,pitchFallback=false}={}) {
  if(!face||face.landmarks?.length!==5)return false;
  if(![face.x,face.y,face.width,face.height,face.yaw,face.pitch,face.roll].every(Number.isFinite))return false;
  if(face.width*width<(final?160:45)||face.height*height<45)return false;
  if(face.x<.01||face.y<.01||face.x+face.width>.99||face.y+face.height>.99)return false;
  // A source-verified horizontal seed can see a face off-axis. It supplies
  // rays for local geometry only; final framing must still pass the strict gate.
  const pitchLimit=(navigationReference&&!final)||(final&&pitchFallback)?25:10;
  if(Math.abs(face.yaw)>(staticView?22:12)||Math.abs(face.pitch)>pitchLimit||(!final&&Math.abs(face.roll)>25))return false;
  const p=face.landmarks;
  if(p.some(q=>![q.x,q.y].every(Number.isFinite)||q.x<face.x||q.x>face.x+face.width||q.y<face.y||q.y>face.y+face.height))return false;
  const eyes=(p[0].y+p[1].y)/2,mouth=(p[3].y+p[4].y)/2;
  // The device reports a nonzero pose.roll even when both returned eye
  // centres have identical scanlines. For rendered uprightness use measured
  // eye-line slope in actual raster pixels, retaining pose.roll as evidence.
  // This is a pixel criterion, never a world Euler conversion or relabelling.
  const eyeRoll=Math.atan2((p[1].y-p[0].y)*height,Math.abs((p[1].x-p[0].x)*width))*180/Math.PI;
  if(final&&(Math.abs(eyeRoll)>8||face.block!==0))return false;
  return mouth>eyes&&p[2].y>eyes&&p[2].y<mouth;
}

export function fitStaticLandmarks(observations) {
  if(observations.length!==4)return {error:'STATIC_OBSERVATIONS_INCOMPLETE'};
  const points=[],evidence=[];
  for(let index=0;index<5;index++){
    const views=observations.map(o=>{
      const pixel=[o.face.landmarks[index].x*o.snap.width,o.face.landmarks[index].y*o.snap.height];
      return {camPos:o.adapter.camPos,dir:o.adapter.rayDir(pixel),pixel,
        faceWidthPx:o.face.width*o.snap.width,project:X=>o.adapter.project(X)};
    });
    const width=median(views.map(v=>v.faceWidthPx)),tol=Math.max(2,width*.015);
    const fitted=consensusTriangulate(views.slice(0,3),{minParallaxDeg:2,pixelTol:tol,refinePasses:3});
    const p=fitted.point?views[3].project(fitted.point):null;
    const independent=p?.front?Math.hypot(p.px-views[3].pixel[0],p.py-views[3].pixel[1]):Infinity;
    const pass=!fitted.error&&fitted.inlierCount===3&&fitted.medianPx<=tol&&
      fitted.p90Px<=Math.max(4,width*.03)&&independent<=Math.max(4,width*.03);
    evidence.push({index,pass,medianPx:fitted.medianPx,p90Px:fitted.p90Px,independentPx:independent});
    if(!pass)return {error:'STATIC_REPROJECTION_FAILED',evidence};
    points.push(fitted.point);
  }
  return {points,evidence};
}

export function localFaceGeometry(points,reference,data,viewport,{preserveSourceHeight=false,useNoseHeight=false}={}) {
  const eyeDistance=len(sub(points[1],points[0]));
  if(!(eyeDistance>1e-7))return {error:'LOCAL_SUPPORT_UNKNOWN'};
  // A face-surface anchor, never an invented back-of-head centre.
  let anchor=scale(points.slice(0,3).reduce((a,p)=>add(a,p),[0,0,0]),1/3);
  const worldUp=norm(reference.snap.camera.up);
  if(useNoseHeight)anchor=add(anchor,scale(worldUp,dot(points[2],worldUp)-dot(anchor,worldUp)));
  if(preserveSourceHeight){
    // Keep the elevation that the horizontal source view actually verified.
    // Bound it by measured eye/mouth support; never invent a face distance or
    // tilt the camera to compensate for choosing an elevated eye/nose pivot.
    const heights=points.map(p=>dot(p,worldUp)),sourceHeight=dot(reference.adapter.camPos,worldUp);
    const height=Math.max(Math.min(...heights),Math.min(Math.max(...heights),sourceHeight));
    anchor=add(anchor,scale(worldUp,height-dot(anchor,worldUp)));
  }
  const referenceFront=sub(reference.adapter.camPos,anchor);
  const front=norm(sub(referenceFront,scale(worldUp,dot(referenceFront,worldUp))));
  let right=norm(sub(points[1],points[0]));
  right=norm(sub(right,scale(front,dot(right,front))));
  const up=worldUp;
  right=norm(cross(up,front));
  const x=data.getProp('x'),y=data.getProp('y'),z=data.getProp('z');
  if(!x||!y||!z)return {error:'LOCAL_SUPPORT_UNKNOWN'};
  const nearest=points.map(()=>Infinity);
  for(let i=0;i<x.length;i++){
    if(!Number.isFinite(x[i])||!Number.isFinite(y[i])||!Number.isFinite(z[i]))continue;
    // Spatial support verifies already-triangulated landmarks; it does not
    // choose the densest cluster, infer a head shell, or select foreground depth.
    for(let j=0;j<5;j++){
      const dx=x[i]-points[j][0],dy=y[i]-points[j][1],dz=z[i]-points[j][2];
      nearest[j]=Math.min(nearest[j],dx*dx+dy*dy+dz*dz);
    }
  }
  for(let j=0;j<5;j++)nearest[j]=Math.sqrt(nearest[j]);
  // Two eyes plus nose provide distributed local navigation support. Mouth
  // centres need not coincide with PLY centres (a Gaussian is not a surface
  // vertex); their independent reprojection and final visible patches still
  // must pass. This does not pretend to establish full head depth.
  if(nearest.slice(0,3).some(d=>d>eyeDistance*.15))return {error:'LOCAL_SUPPORT_UNKNOWN',nearest,eyeDistance};
  const face=reference.face,corners=[];
  for(const px of [face.x,face.x+face.width])for(const py of [face.y,face.y+face.height]){
    const ray=reference.adapter.rayDir([px*reference.snap.width,py*reference.snap.height]);
    const denom=dot(ray,front),t=dot(sub(anchor,reference.adapter.camPos),front)/denom;
    if(!Number.isFinite(t)||t<=0)return {error:'FACE_BOUNDS_UNKNOWN'};
    corners.push(add(reference.adapter.camPos,scale(ray,t)));
  }
  const half={x:0,u:0,f:Math.max(...points.map(p=>Math.abs(dot(sub(p,anchor),front))),...nearest)};
  for(const p of corners){half.x=Math.max(half.x,Math.abs(dot(sub(p,anchor),right)));half.u=Math.max(half.u,Math.abs(dot(sub(p,anchor),up)));}
  if(!(half.x>0&&half.u>0&&half.f>0))return {error:'FACE_BOUNDS_UNKNOWN'};
  // Restricted face-only composition: these bounds cannot prove hair/ears or
  // back-of-head coverage. Leave image margin and record that limitation.
  const fit=fitOpeningDistance({pivot:anchor,front,up,half,viewport,fovY:60,heightFraction:.55,widthFraction:.82});
  if(!fit)return {error:'FACE_FIT_FAILED'};
  return {pivot:anchor,front,up,headHalf:half,eyeDistance,fitDistance:fit.r,
    fitFovY:60,fitAspect:viewport.width/viewport.height,fitMeasured:fit.measured,
    framingSource:'face-only',localSupport:{nearest,eyeDistance,supportedLandmarks:[0,1,2]},bounds:corners};
}

// One small vertical orbit on the existing local face envelope. The direction
// comes from independently reconstructed eye/mouth support, never phone pose
// or a vendor Euler sign. Both camera endpoints share a circle; its optical
// axis stays horizontal by moving the aim height together with the camera.
export function localVerticalArc(geometry,points,viewport) {
  if(points.length!==5||!geometry.bounds?.length)return null;
  const {pivot,front,up,fitDistance:r}=geometry;
  const eyes=scale(add(points[0],points[1]),.5),mouth=scale(add(points[3],points[4]),.5);
  let normal=cross(sub(points[1],points[0]),sub(eyes,mouth));
  if(len(normal)<geometry.eyeDistance*geometry.eyeDistance*.05)return null;
  normal=norm(normal);if(dot(normal,front)<0)normal=scale(normal,-1);
  const cap=10*Math.PI/180;
  let angle=Math.max(-cap,Math.min(cap,Math.atan2(dot(normal,up),dot(normal,front))));
  const heights=points.map(p=>dot(sub(p,pivot),up));
  const shift=Math.max(Math.min(...heights),Math.min(Math.max(...heights),r*Math.sin(angle)));
  angle=Math.asin(Math.max(-1,Math.min(1,shift/r)));
  if(!Number.isFinite(angle)||Math.abs(angle)<Math.PI/360)return null;
  const target=add(pivot,scale(up,shift)),distance=r*Math.cos(angle);
  const half={...geometry.headHalf,u:Math.max(...geometry.bounds.map(p=>Math.abs(dot(sub(p,target),up))))};
  const tangent=Math.tan(geometry.fitFovY*Math.PI/360),depth=distance-half.f;
  const measured={heightFraction:half.u/(depth*tangent),widthFraction:half.x/(depth*tangent*viewport.width/viewport.height)};
  // A bounded local adjustment may use the reserved image margin. This is
  // still face-only support; the actual final render must pass all visibility,
  // pose and reprojection checks before any profile can be saved.
  if(!(depth>0)||measured.heightFraction>.67||measured.widthFraction>.90)return null;
  return {...geometry,pivot:target,fitDistance:distance,headHalf:half,fitMeasured:measured,
    navigationArc:{center:pivot.slice(),radius:r,angleDegrees:angle*180/Math.PI,
      start:add(pivot,scale(front,r)),end:add(target,scale(front,distance))}};
}

// Exposure/structure checks retain absolute contrast; normalized correlation
// alone would accept an opaque white veil. Unknown windows never pass.
export function facePatchEvidence(snap,face) {
  const radius=Math.max(3,Math.round(face.width*snap.width*.055));
  return face.landmarks.map(p=>{
    const values=[];let white=0;
    for(let y=Math.round(p.y*snap.height)-radius;y<=Math.round(p.y*snap.height)+radius;y++)
      for(let x=Math.round(p.x*snap.width)-radius;x<=Math.round(p.x*snap.width)+radius;x++){
        if(x<0||y<0||x>=snap.width||y>=snap.height)continue;
        const i=(y*snap.width+x)*4,r=snap.rgba[i],g=snap.rgba[i+1],b=snap.rgba[i+2];
        values.push(.2126*r+.7152*g+.0722*b);if(Math.min(r,g,b)>240)white++;
      }
    const mean=values.reduce((a,b)=>a+b,0)/values.length;
    const contrast=Math.sqrt(values.reduce((a,b)=>a+(b-mean)**2,0)/values.length);
    return {contrast,whiteFraction:white/values.length,pass:values.length>=25&&contrast>=8&&white/values.length<.4};
  });
}
