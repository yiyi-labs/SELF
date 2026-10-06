import test from 'node:test';
import assert from 'node:assert/strict';
import { usableObservation,fitStaticLandmarks,localFaceGeometry,facePatchEvidence } from '../portrait-localization.js';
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
