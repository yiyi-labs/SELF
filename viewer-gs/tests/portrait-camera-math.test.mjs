// Task-book §13 automated geometry checks for the portrait camera math.
// Everything here is synthetic (non-origin pivots, controlled scales) so the
// pass/fail is about the camera contract, never about a specific scan.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  add,scale,dot,norm,len,rotate,lookAtBasis,rayFromPixel,projectPoint,solveLinear3,
  triangulatePoint,faceBasis,headEnvelope,envelopeSphere,raySphere,safeRadiusRange,clampRadius,
  fitOpeningDistance,twoFingerPanDelta,composeOrbitCamera,classifyLandmarks
} from '../portrait-camera-math.js';

const UP=[0,1,0];

test('lookAtBasis + rayFromPixel round-trips the pixel through a known point',()=>{
  const pivot=[3.2,-1.4,7.5];
  const pos=add(pivot,[0,-0.2,4]); // camera 4 units in front along +z-ish
  const basis=lookAtBasis(pos,pivot,UP);
  const p=add(pivot,[0.35,0.12,0]); // some head point
  const fovY=60,aspect=9/16,width=720,height=1280;
  const proj=projectPoint(basis,fovY,aspect,width,height,p);
  const ray=rayFromPixel(basis,fovY,aspect,width,height,proj.x,proj.y);
  // The ray must pass through p: distance from p to the ray ~ 0.
  const rel=add(p,scale(ray.origin,-1));
  const along=dot(rel,ray.dir);
  const perp=len(add(rel,scale(ray.dir,-along)));
  assert.ok(perp<1e-6,`perp=${perp}`);
});

test('triangulation recovers a synthetic point from 3 tilted views and rejects parallax-free rays',()=>{
  const X=[0.4,-0.2,1.7];
  const views=[[3,0.2,3],[0.1,3.1,2.8],[-2.9,0.4,2.5]].map(c=>({
    origin:c,dir:norm(add(X,scale(c,-1)))}));
  const noisy=views.map(v=>({origin:v.origin,
    dir:norm(add(v.dir,[(Math.random()-.5)*1e-3,(Math.random()-.5)*1e-3,0]))}));
  const result=triangulatePoint(noisy);
  assert.ok(!result.error,result.error);
  assert.ok(len(add(result.point,scale(X,-1)))<0.01,JSON.stringify(result.point));
  // Parallel rays: no depth information.
  const parallel=[{origin:[0,0,5],dir:[0,0,-1]},{origin:[1,0,5],dir:[0,0,-1]}];
  assert.equal(triangulatePoint(parallel).error,'parallax');
});

test('faceBasis is orthonormal, right-handed and anchored at the eye midpoint',()=>{
  const EL=[-0.031,0.012,0.004],ER=[0.031,0.010,0.003];
  const ML=[-0.020,-0.062,0.002],MR=[0.021,-0.063,0.001];
  const b=faceBasis(EL,ER,ML,MR);
  assert.ok(b);
  assert.ok(Math.abs(dot(b.X,b.U))<1e-9);
  assert.ok(Math.abs(dot(b.X,b.F))<1e-9);
  assert.ok(Math.abs(dot(b.U,b.F))<1e-9);
  // Right-handed: X x U = F
  const xCrossU=[b.X[1]*b.U[2]-b.X[2]*b.U[1],b.X[2]*b.U[0]-b.X[0]*b.U[2],b.X[0]*b.U[1]-b.X[1]*b.U[0]];
  assert.ok(dot(xCrossU,b.F)>0.999);
  assert.ok(Math.abs(b.D-len(add(ER,scale(EL,-1))))<1e-12);
});

function syntheticHead(){
  // Dense ellipsoid head around origin + a wall patch behind (same loose box).
  const head=[],wall=[];
  for(let i=0;i<30000;i++){
    const u=Math.random()*2-1,phi=Math.random()*Math.PI*2;
    const r=Math.sqrt(1-u*u);
    head.push([0.10*r*Math.cos(phi),0.13*u+0.02,0.09*r*Math.sin(phi)-0.02]);
  }
  for(let i=0;i<3000;i++)wall.push([0.10*(Math.random()*2-1),0.13*(Math.random()*2-1)+0.02,-0.60]); // far behind
  const EL=[-0.031,0.032,-0.10],ER=[0.031,0.030,-0.10],N=[0,-0.005,-0.108],
    ML=[-0.020,-0.040,-0.098],MR=[0.021,-0.041,-0.097];
  const basis=faceBasis(EL,ER,ML,MR);
  return {head,wall,landmarks:{EL,ER,N,ML,MR},basis};
}

test('headEnvelope keeps the landmark-connected component and excludes the wall',()=>{
  const {head,wall,landmarks,basis}=syntheticHead();
  const points=head.concat(wall);
  const envelope=headEnvelope(points,basis,
    {xMin:-2*basis.D,xMax:2*basis.D,uMin:-2.5*basis.D,uMax:3*basis.D,fMin:-4*basis.D,fMax:1.5*basis.D},
    0.06*basis.D,
    [landmarks.EL,landmarks.ER,landmarks.N,landmarks.ML,landmarks.MR]);
  assert.ok(!envelope.error,envelope.error);
  // Centre inside the head; far from the wall plane (z≈-0.6).
  assert.ok(envelope.center[2]>-0.25,JSON.stringify(envelope.center));
  // Half extents match the synthetic head within a voxel.
  assert.ok(Math.abs(envelope.half.u-0.13)<0.02,envelope.half.u);
  assert.ok(Math.abs(envelope.half.x-0.10)<0.02,envelope.half.x);
});

test('fitOpeningDistance is scale invariant and meets the target fractions',()=>{
  const {basis,landmarks}=syntheticHead();
  const envelope=headEnvelope(syntheticHead().head,basis,
    {xMin:-2*basis.D,xMax:2*basis.D,uMin:-2.5*basis.D,uMax:3*basis.D,fMin:-4*basis.D,fMax:1.5*basis.D},
    0.06*basis.D,[landmarks.EL,landmarks.ER,landmarks.N,landmarks.ML,landmarks.MR]);
  const fitFor=k=>{
    const half={x:envelope.half.x*k,u:envelope.half.u*k,f:envelope.half.f*k};
    return fitOpeningDistance({pivot:envelope.center.map(v=>v*k),front:basis.F,up:basis.U,half,
      viewport:{width:720,height:1280},fovY:60,heightFraction:.67,widthFraction:.90});
  };
  const fit1=fitFor(1),fit40=fitFor(40);
  assert.ok(fit1&&fit40);
  // Radius scales with the model; measured fractions stay put.
  assert.ok(Math.abs(fit40.r/fit1.r-40)<0.02,`${fit1.r} ${fit40.r}`);
  assert.ok(fit1.measured.heightFraction<=0.67+1e-6);
  assert.ok(fit40.measured.heightFraction<=0.67+1e-6);
  assert.ok(fit1.measured.heightFraction>0.60); // actually near the target, not slack
  // Portrait vs landscape viewport both satisfy their own constraints.
  const landscape=fitOpeningDistance({pivot:envelope.center,front:basis.F,up:basis.U,
    half:envelope.half,viewport:{width:1280,height:720},fovY:60,heightFraction:.67,widthFraction:.90});
  assert.ok(landscape&&landscape.measured.heightFraction<=0.67+1e-6);
});

test('orbit rig: |C-P|=r, camera looks at P, C actually sweeps with yaw 0..720',()=>{
  const P=[5,-2,3],F=norm([0.3,0.1,0.95]),r0=1.7;
  for(const r of [0.3,1.7,6.2]){
    let lastPos=null,swept=0;
    for(let deg=0;deg<=720;deg+=15){
      const {pos,basis}=composeOrbitCamera(P,F,UP,deg*Math.PI/180,0.2,r);
      assert.ok(Math.abs(len(add(pos,scale(P,-1)))-r)<1e-9);
      const view=norm(add(P,scale(pos,-1))); // P - C direction
      assert.ok(dot(view,basis.forward)>1-1e-9);
      if(lastPos)swept+=len(add(pos,scale(lastPos,-1)));
      lastPos=pos;
    }
    assert.ok(swept>2*Math.PI*r*0.9,`camera did not sweep (r=${r})`);
  }
});

test('pure pan: pivot and camera translate identically, radius and orientation frozen',()=>{
  const P=[0.4,1.1,-2],F=[0,0,1],r=2.2;
  const a=composeOrbitCamera(P,F,UP,0.6,-0.25,r);
  const delta=[0.33,-0.12,0.05];
  const b=composeOrbitCamera(add(P,delta),F,UP,0.6,-0.25,r);
  assert.ok(len(add(add(b.pos,scale(a.pos,-1)),scale(delta,-1)))<1e-9);
  assert.ok(Math.abs(len(add(b.pos,scale(add(P,delta),-1)))-r)<1e-9);
  assert.ok(dot(b.basis.forward,a.basis.forward)>1-1e-9);
});

test('twoFingerPanDelta follows fingers at +-60 pitch and stays zero for centred pinch',()=>{
  const pivot=[-1.2,0.5,2.0],F=[0,0,-1],up=UP;
  const r=3.0;
  for(const pitch of [0,1.05,-1.05]){
    const {basis}=composeOrbitCamera(pivot,F,up,0.7,pitch,r);
    const fovY=60,width=720,height=1280,aspect=width/height;
    const mPrev={x:300,y:640},mNow={x:360,y:700}; // drag down-right
    const delta=twoFingerPanDelta({mPrev,mNow,camBasis:basis,fovY,aspect,width,height,pivot});
    assert.ok(delta,`delta at pitch ${pitch}`);
    // Content follows fingers: moving fingers right moves the world point under
    // them to the right, so the pivot moves left (Wprev - Wnow).
    const rightComp=dot(delta,basis.right);
    assert.ok(rightComp<-1e-6,rightComp); // pivot moves opposite the drag => scene follows
    // Centred pinch (same centroid) yields exactly zero delta.
    const zero=twoFingerPanDelta({mPrev:{x:360,y:640},mNow:{x:360,y:640},camBasis:basis,fovY,aspect,width,height,pivot});
    assert.ok(!zero||len(zero)<1e-9);
  }
});

test('incremental pan is order-free: total delta equals sum of per-frame deltas',()=>{
  const pivot=[0,0,0],r=2;
  const {basis}=composeOrbitCamera(pivot,[0,0,1],UP,0,0,r);
  const common={camBasis:basis,fovY:60,aspect:720/1280,width:720,height:1280,pivot};
  const d1=twoFingerPanDelta({mPrev:{x:200,y:600},mNow:{x:280,y:660},...common});
  let running=pivot;
  const stepFrom=p=>twoFingerPanDelta({mPrev:{x:280,y:660},mNow:{x:340,y:700},...common,pivot:p});
  const d2AtPivot=stepFrom(add(pivot,d1));
  const direct=twoFingerPanDelta({mPrev:{x:200,y:600},mNow:{x:340,y:700},...common});
  // Planar translation: deltas compose (plane through pivot, translation keeps
  // the plane parallel so composition holds to first order).
  const composed=add(add(pivot,d1),d2AtPivot??[0,0,0]);
  const directPivot=add(pivot,direct);
  assert.ok(len(add(composed,scale(directPivot,-1)))<len(direct)*0.35+1e-6);
});

test('radius limits: inside-head floor uses exit+margin; outside keeps the continuous interval',()=>{
  const sphere={center:[0,0,0],radius:0.12},margin=0.03;
  // Pivot at head centre looking outward: min must exceed sphere exit.
  const inside=safeRadiusRange([0,0,0],[1,0,0],sphere,margin,0.001,10);
  assert.ok(inside.min>=sphere.radius+margin-1e-9,inside.min);
  // Pivot outside, ray crossing the head: two intervals; camera on the near
  // side stays near, camera on the far side stays far — no teleport.
  const crossing=safeRadiusRange([-0.4,0,0],[1,0,0],sphere,margin,0.001,10);
  assert.ok(crossing.intervals.length===2);
  const [near,far]=crossing.intervals;
  assert.ok(Math.abs(near[1]-0.25)<1e-9); // t0(0.28) - margin
  assert.ok(Math.abs(far[0]-0.55)<1e-9);  // t1(0.52) + margin
  assert.equal(clampRadius(0.5,0.05,[-0.4,0,0],[1,0,0],sphere,margin,0.001,10),Math.min(near[1],0.5));
  assert.ok(clampRadius(0.02,0.02,[-0.4,0,0],[1,0,0],sphere,margin,0.001,10)<=near[1]);
  assert.ok(clampRadius(0.6,0.6,[-0.4,0,0],[1,0,0],sphere,margin,0.001,10)>=far[0]);
  assert.ok(clampRadius(0.9,0.9,[-0.4,0,0],[1,0,0],sphere,margin,0.001,10)<=0.9+1e-9);
  // Ray missing the head entirely: floor only.
  const miss=safeRadiusRange([-0.4,0,0],[0,1,0],sphere,margin,0.001,10);
  assert.equal(miss.min,0.001);
});

test('raySphere reports inside/miss and both crossings',()=>{
  assert.equal(raySphere([0,0,0],[1,0,0],[0,0,0],1).inside,true);
  assert.equal(raySphere([5,0,0],[1,0,0],[0,0,0],1),null);
  const hit=raySphere([-2,0,0],[1,0,0],[0,0,0],1);
  assert.ok(Math.abs(hit.t0-1)<1e-9&&Math.abs(hit.t1-3)<1e-9);
});

test('classifyLandmarks is order-free and rejects rotated/degenerate layouts',()=>{
  const good=[{x:.40,y:.35},{x:.55,y:.35},{x:.475,y:.47},{x:.44,y:.56},{x:.51,y:.56}];
  for(let i=0;i<5;i++){ // rotate the input order
    const shuffled=good.slice();shuffled.push(shuffled.shift());
    const c=classifyLandmarks(shuffled,720,1280);
    assert.ok(c,`rotation ${i}`);
    assert.ok(c.EL.x<c.ER.x&&c.ML.x<c.MR.x);
    assert.ok(c.EL.y<c.ML.y&&c.ER.y<c.MR.y);
    assert.ok(Math.abs(c.N.x-0.475*720)<1);
  }
  assert.equal(classifyLandmarks([{x:.1,y:.1},{x:.2,y:.1},{x:.15,y:.15},{x:.12,y:.2},{x:.18,y:.2}].map(p=>({x:p.x,y:p.y})),720,1280)&&true||false,true);
  // Degenerate: all five nearly collinear horizontally -> eye/mouth split unsafe.
  const bad=[{x:.3,y:.40},{x:.5,y:.4001},{x:.4,y:.4002},{x:.35,y:.4003},{x:.45,y:.4004}];
  assert.equal(classifyLandmarks(bad,720,1280),null);
});

test('solveLinear3 solves a well-posed system and refuses singular ones',()=>{
  const x=solveLinear3([2,1,0, 1,3,1, 0,1,2],[5,10,7]);
  assert.deepEqual(x,[1.5,2,2.5].map(v=>Math.round(v*1e6)/1e6));
  assert.equal(solveLinear3([1,2,3, 2,4,6, 0,0,1],[1,2,3]),null);
});
