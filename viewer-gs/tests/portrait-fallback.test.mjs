import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {resolveModelPortrait} from '../portrait-model-resolver.js';
import {PORTRAIT_CONFIG} from '../portrait-localization.js';
import {add,scale,cross,lookAtBasis,projectPoint,rayFromPixel} from '../portrait-camera-math.js';

for(const failure of ['missing-face','native-error'])test('production resolver retains the last verified face after arc '+failure,async()=>{
  const front=[Math.sin(2*Math.PI/3),0,Math.cos(2*Math.PI/3)],right=cross([0,1,0],front);
  const points=[[-.03,.03,0],[.03,.03,0],[0,0,.01],[-.02,-.03,0],[.02,-.03,0]]
    .map(([x,y,z])=>add(scale(right,x),add([0,y,0],scale(front,z+y*.04))));
  let verifyCount=0;
  class Rig {
    async prepare(){return {contract:{ok:true,id:'synthetic-calibrated',rowOrder:0}};}
    async destroy(){}
    async shoot(o){
      const rgba=new Uint8Array(o.width*o.height*4);
      for(let i=0;i<rgba.length;i++)rgba[i]=(Math.floor(i/4)%2)?180:30;
      return {id:o.id,camera:o,width:o.width,height:o.height,rgba};
    }
  }
  const project=snap=>{
    const b=lookAtBasis(snap.camera.pos,snap.camera.target,snap.camera.up),aspect=snap.width/snap.height;
    return {camPos:snap.camera.pos,rayDir:p=>rayFromPixel(b,60,aspect,snap.width,snap.height,...p).dir,
      project:p=>{const q=projectPoint(b,60,aspect,snap.width,snap.height,p);return {front:!q.behind,px:q.x,py:q.y};}};
  };
  const result=await resolveModelPortrait({view:{assetSha256:'a'.repeat(64),target:[0,0,0],camera:[0,0,4],up:[0,1,0],portraitAttemptVersion:'test'},
    data:{getProp:k=>points.map(p=>p[['x','y','z'].indexOf(k)])},viewport:{width:600,height:1000},focusRunId:'test',send(){}},
    {SnapshotRig:Rig,fnv1a32:()=>123,makeProject:project,requestDetection:async(_env,snap)=>{
      const final=snap.id.includes('-verify');if(final&&++verifyCount>1){
        if(failure==='native-error')throw new Error('optional inference unavailable');
        return {fnv:123,layoutId:'synthetic',faces:[]};
      }
      const a=project(snap),landmarks=points.map(p=>{const q=a.project(p);return {x:q.px/snap.width,y:q.py/snap.height};});
      const xs=landmarks.map(p=>p.x),ys=landmarks.map(p=>p.y),pad=(Math.max(...xs)-Math.min(...xs))*.4;
      return {fnv:123,layoutId:'synthetic',faces:[{x:Math.min(...xs)-pad,y:Math.min(...ys)-pad,
        width:Math.max(...xs)-Math.min(...xs)+2*pad,height:Math.max(...ys)-Math.min(...ys)+2*pad,
        landmarks,yaw:0,pitch:final?18:0,roll:0,block:0}]};
    }});
  assert.ok(verifyCount>1,'must exercise a failed later arc: '+JSON.stringify(result));
  assert.equal(result.error,undefined);assert.equal(result.verified,false);assert.equal(result.pitchLimited,true);
  assert.equal(result.visibilityEvidence.pose.pitch,18);assert.equal(result.front[1],0);
  assert.ok(result.visibilityEvidence.errors.every(e=>e<1e-6));
});

test('cached pitch fallback is distinct from strict profile and requires asset/input/algorithm identity',()=>{
  const main=readFileSync(new URL('../main.js',import.meta.url),'utf8');
  const body=main.slice(main.indexOf('const validPortrait='),main.indexOf('let portrait2=false;'));
  const view={assetSha256:'a'.repeat(64),portraitInputVersion:'input',portraitAttemptVersion:'r4'};
  const ctx=vm.createContext({view,PORTRAIT_CONFIG,finite3:p=>Array.isArray(p)&&p.length===3&&p.every(Number.isFinite)});
  vm.runInContext(body+'globalThis.validate=validPortrait;',ctx);
  const fallback={version:2,resolverVersion:2,verified:false,pitchLimited:true,confidence:'visible-face-pitch-limited',
    attemptVersion:'r4',renderContractId:'contract',assetHash:view.assetSha256,sourceKind:'capture-reference',inputVersion:'input',
    configHash:PORTRAIT_CONFIG,modelTransformHash:'identity-ply-v1',pivot:[1,2,3],front:[0,0,1],up:[0,1,0],
    headHalf:{x:.1,u:.1,f:.02},fitDistance:.5,fitFovY:60};
  assert.equal(ctx.validate(fallback),false);assert.equal(ctx.validate(fallback,true),true);
  for(const patch of [{attemptVersion:'old'},{assetHash:'b'.repeat(64)},{inputVersion:'old'},{pitchLimited:false}])
    assert.equal(ctx.validate({...fallback,...patch},true),false);
  assert.equal(ctx.validate({...fallback,verified:true,pitchLimited:false,attemptVersion:'old'}),true,'successful profile is not invalidated by fallback algorithm updates');
});
