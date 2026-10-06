import test from 'node:test';
import assert from 'node:assert/strict';
import {sourceCamera} from '../portrait-source-camera.js';
import {makeProject} from '../portrait-focus.js';
import {Mat4,Vec3} from 'playcanvas';
const near=(a,b)=>assert.ok(Math.abs(a-b)<1e-5,`${a} != ${b}`);
function reference(){return {candidate:{source:{imageTimestampNs:'9007199254740993',imageState:'committed',rawToGuideRotationCW:90,
  imageWidth:480,imageHeight:640,calibrationWidth:640,calibrationHeight:480,frameKey:'same-frame'},
  refined:{timestampNs:'9007199254740993',width:640,height:480,K:[520,510,315,233],D:Array(8).fill(0),
    position:[-4,-3,2],quatXYZW:[0,Math.SQRT1_2,0,Math.SQRT1_2],sdkFrameIndex:7}},
  detectorWidth:1280,detectorHeight:960,face:{width:320,points:[{x:600,y:400},{x:680,y:400},{x:640,y:480},{x:620,y:530},{x:660,y:530}]}};}
test('non-origin rotated SDK view translation becomes the true camera centre',()=>{
  const c=sourceCamera(reference(),'asset');c.pos.forEach((v,i)=>near(v,[2,3,4][i]));
  const point=[-3,3.2,4.4],p=c.project(point);assert.equal(p.front,true);near(p.px,356.6);near(p.py,253.4);
  assert.notDeepEqual(c.pos,reference().candidate.refined.position);
});
test('source projection agrees with actual PlayCanvas view and anisotropic offset K',()=>{
  const c=sourceCamera(reference(),'asset');
  const world=new Mat4().setLookAt(new Vec3(...c.pos),new Vec3(...c.target),new Vec3(...c.up));
  const project=makeProject({width:640,height:480,camera:{view:world.clone().invert(),K:c.K,fovY:60}},0);
  const point=[-3,3.2,4.4],actual=project.project(point),expected=c.project(point);
  near(actual.px,expected.px);near(actual.py,expected.py);
  project.camPos.forEach((v,i)=>near(v,c.pos[i]));
  const ray=project.rayDir([expected.px,expected.py]),delta=point.map((v,i)=>v-c.pos[i]),n=Math.hypot(...delta);
  ray.forEach((v,i)=>near(v,delta[i]/n));
});
test('nearby timestamps, uncommitted images and unknown pixel calibration reject',()=>{
  let r=reference();r.candidate.refined.timestampNs='9007199254740994';assert.throws(()=>sourceCamera(r),/IDENTITY/);
  r=reference();r.candidate.source.imageState='pending';assert.throws(()=>sourceCamera(r),/IDENTITY/);
  r=reference();r.candidate.refined.D[0]=.1;assert.throws(()=>sourceCamera(r),/CALIBRATION/);
  r=reference();r.candidate.source.rawToGuideRotationCW=270;assert.throws(()=>sourceCamera(r),/PIXEL_CONTRACT/);
});
