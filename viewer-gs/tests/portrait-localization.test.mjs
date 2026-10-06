import test from 'node:test';
import assert from 'node:assert/strict';
import { usableObservation,fitStaticLandmarks,localFaceGeometry,localVerticalArc,facePatchEvidence } from '../portrait-localization.js';
import { add,scale,norm,dot,cross } from '../portrait-camera-math.js';

const face={x:.2,y:.2,width:.6,height:.6,yaw:0,pitch:0,roll:0,block:0,
  landmarks:[{x:.35,y:.35},{x:.65,y:.35},{x:.5,y:.5},{x:.4,y:.65},{x:.6,y:.65}]};
const points=[[-.03,.03,0],[.03,.03,0],[0,0,.01],[-.02,-.03,0],[.02,-.03,0]];
function observation(pos) {
  const forward=norm(scale(pos,-1)),right=norm(cross(forward,[0,1,0])),up=norm(cross(right,forward));
  const fy=640/Math.tan(Math.PI/6);
  const project=p=>{const r=add(p,scale(pos,-1)),depth=dot(r,forward);
    return {front:depth>0,px:640+fy*dot(r,right)/depth,py:640-fy*dot(r,up)/depth};};
  const rayDir=([x,y])=>norm(add(forward,add(scale(right,(x-640)/fy),scale(up,(640-y)/fy))));
  return {snap:{width:1280,height:1280,camera:{pos,up:[0,1,0]}},
    adapter:{camPos:pos,project,rayDir},face:{...face,landmarks:points.map(p=>{const q=project(p);return {x:q.px/1280,y:q.py/1280};})}};
}
test('missing angles and side/rolled final views cannot pass as frontal',()=>{
  assert.equal(usableObservation(face,1280,1280,{final:true}),true);
  for(const patch of [{yaw:null},{pitch:undefined},{yaw:13},{block:1},{landmarks:[]}])
    assert.equal(usableObservation({...face,...patch},1280,1280,{final:true}),false);
  assert.equal(usableObservation({...face,roll:17},1280,1280,{final:true}),true);
  const tilted=face.landmarks.map((p,i)=>i===1?{...p,y:p.y+.12}:p);
  assert.equal(usableObservation({...face,landmarks:tilted},1280,1280,{final:true}),false);
});
test('static fit requires an independent observation with strict reprojection',()=>{
  const observations=[[0,0,.6],[.07,0,.6],[-.07,0,.6],[.1,0,.6]].map(observation);
  const good=fitStaticLandmarks(observations);
  assert.equal(good.error,undefined);assert.ok(good.points.every((p,i)=>Math.hypot(...add(p,scale(points[i],-1)))<1e-6));
  observations[3].face.landmarks[2].y+=.1;
  assert.equal(fitStaticLandmarks(observations).error,'STATIC_REPROJECTION_FAILED');
});

test('source navigation pitch tolerance never relaxes final or unsourced acceptance',()=>{
  const seed={...face,pitch:19};
  assert.equal(usableObservation(seed,1280,1280),false);
  assert.equal(usableObservation(seed,1280,1280,{navigationReference:true}),true);
  assert.equal(usableObservation(seed,1280,1280,{staticView:true,navigationReference:true}),true);
  assert.equal(usableObservation(seed,1280,1280,{final:true,navigationReference:true}),false);
  assert.equal(usableObservation({...seed,pitch:26},1280,1280,{navigationReference:true}),false);
});
test('face geometry requires actual distributed PLY support and records face-only limits',()=>{
  const data={getProp:name=>points.map(p=>p[['x','y','z'].indexOf(name)])};
  const reference=observation([0,0,.6]);
  const good=localFaceGeometry(points,reference,data,{width:500,height:1000});
  assert.equal(good.error,undefined);assert.equal(good.framingSource,'face-only');
  assert.ok(Math.abs(dot(good.front,good.up))<1e-9,'opening camera must be level');
  assert.ok(good.fitDistance>0&&good.fitMeasured.heightFraction<=.551&&good.fitMeasured.widthFraction<=.821);
  const unrelated={getProp:()=>[10,11,12]};
  assert.equal(localFaceGeometry(points,reference,unrelated,{width:500,height:1000}).error,'LOCAL_SUPPORT_UNKNOWN');
});
test('height of the reference camera does not tilt the final opening camera',()=>{
  const data={getProp:name=>points.map(p=>p[['x','y','z'].indexOf(name)])};
  const good=localFaceGeometry(points,observation([0,-.3,.6]),data,{width:500,height:1000});
  assert.equal(good.error,undefined);assert.ok(Math.abs(good.front[1])<1e-9);
  assert.deepEqual(good.up,[0,1,0]);
});
test('constant or white veil windows are unknown despite valid five-point detection',()=>{
  const snap={width:100,height:100,rgba:new Uint8Array(40000).fill(255)};
  assert.ok(facePatchEvidence(snap,face).every(p=>!p.pass));
  snap.rgba.fill(128);assert.ok(facePatchEvidence(snap,face).every(p=>!p.pass));
});
test('source close view preserves a measured reference height without camera tilt',()=>{
  const data={getProp:name=>points.map(p=>p[['x','y','z'].indexOf(name)])};
  for(const height of [-.02,-.3,.3]){
    const good=localFaceGeometry(points,observation([0,height,.6]),data,{width:500,height:1000},{preserveSourceHeight:true});
    assert.equal(good.error,undefined);
    assert.ok(Math.abs(good.pivot[1]-Math.max(-.03,Math.min(.03,height)))<1e-9);
    assert.ok(Math.abs(dot(good.front,good.up))<1e-9);
  }
});

test('local alternate uses the measured nose height and recomputes its horizontal FOV fit',()=>{
  const data={getProp:name=>points.map(p=>p[['x','y','z'].indexOf(name)])};
  const good=localFaceGeometry(points,observation([0,.3,.6]),data,{width:500,height:1000},{useNoseHeight:true});
  assert.equal(good.error,undefined);assert.equal(good.pivot[1],points[2][1]);
  assert.equal(good.front[1],0);assert.deepEqual(good.up,[0,1,0]);
  assert.ok(good.fitMeasured.heightFraction<=.551&&good.fitMeasured.widthFraction<=.821);
});

test('vertical refinement moves on a small circle, remains horizontal and is invariant to model scale/location/yaw',()=>{
  for(const sign of [-1,1])for(const sceneScale of [.1,1,10])for(const yaw of [0,.7]){
    const tilt=sign*.3;
    const transform=p=>[7+sceneScale*(p[0]*Math.cos(yaw)+p[2]*Math.sin(yaw)),
      -3+sceneScale*p[1],2+sceneScale*(-p[0]*Math.sin(yaw)+p[2]*Math.cos(yaw))];
    const modelPoints=points.map(p=>transform([p[0],p[1]*Math.cos(tilt)-p[2]*Math.sin(tilt),p[1]*Math.sin(tilt)+p[2]*Math.cos(tilt)]));
    const pivot=transform([0,0,0]),front=[Math.sin(yaw),0,Math.cos(yaw)];
    const bounds=[[-.07,-.08,0],[-.07,.08,0],[.07,-.08,0],[.07,.08,0]].map(transform);
    const g={pivot,front,up:[0,1,0],fitDistance:.65*sceneScale,eyeDistance:.06*sceneScale,fitFovY:60,
      headHalf:{x:.07*sceneScale,u:.08*sceneScale,f:.02*sceneScale},bounds};
    const arc=localVerticalArc(g,modelPoints,{width:500,height:1000});assert.ok(arc);
    const a=arc.navigationArc;
    for(const p of [a.start,a.end])assert.ok(Math.abs(Math.hypot(...add(p,scale(a.center,-1)))-a.radius)<1e-9);
    assert.ok(Math.abs(a.angleDegrees)<=10.000001&&Math.abs(a.angleDegrees)>=.5);
    assert.ok(Math.abs(a.end[1]-a.start[1])>sceneScale*.001,'camera must move, not rotate in place');
    assert.equal(a.end[1],arc.pivot[1]);assert.deepEqual(arc.up,[0,1,0]);assert.deepEqual(arc.front,front);
    assert.ok(arc.pivot[1]>=Math.min(...modelPoints.map(p=>p[1]))-1e-9&&arc.pivot[1]<=Math.max(...modelPoints.map(p=>p[1]))+1e-9);
  }
});

test('pitch-only fallback retains final visibility restrictions without pretending to be frontal',()=>{
  const tilted={...face,pitch:19};
  assert.equal(usableObservation(tilted,1280,1280,{final:true}),false);
  assert.equal(usableObservation(tilted,1280,1280,{final:true,pitchFallback:true}),true);
  for(const patch of [{yaw:20},{pitch:null},{block:1},{x:-.1},{pitch:26}])
    assert.equal(usableObservation({...tilted,...patch},1280,1280,{final:true,pitchFallback:true}),false);
});

test('vertical refinement rejects an unmeasurable plane or an envelope that would exceed the image',()=>{
  const g={pivot:[0,0,0],front:[0,0,1],up:[0,1,0],fitDistance:.1,eyeDistance:.06,fitFovY:60,
    headHalf:{x:.3,u:.3,f:.02},bounds:[[-.3,-.3,0],[.3,.3,0]]};
  assert.equal(localVerticalArc(g,Array(5).fill([0,0,0]),{width:500,height:1000}),null);
  const tilted=points.map(p=>[p[0],p[1],p[2]+p[1]*.3]);
  assert.equal(localVerticalArc(g,tilted,{width:500,height:1000}),null);
});
