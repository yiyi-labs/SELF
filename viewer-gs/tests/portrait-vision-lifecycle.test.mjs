import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { transformSync } from 'esbuild';
const source=readFileSync(new URL('../../entry/src/main/ets/services/HuaweiPortraitVisionService.ets',import.meta.url),'utf8')
  .replace(/^import .*;\r?\n/gm,'').replace(/export /g,'');
const code=transformSync(source+'\nglobalThis.Service=HuaweiPortraitVisionService;',{loader:'ts'}).code;
function fixture(){
  let now=100,idle=true,releaseAllowed=true,init=0,released=0,detects=0,resolve;
  const native={init:async()=>{init++;return true;},release:async()=>{released++;},detect:()=>{detects++;return new Promise(r=>{resolve=r;});}};
  const context=vm.createContext({faceDetector:native,canIUse:()=>true,Date:{now:()=>now}});
  vm.runInContext(code,context);
  const service=new context.Service(()=>idle,()=>releaseAllowed);
  return {service,setIdle:v=>{idle=v;},setReleaseAllowed:v=>{releaseAllowed=v;},setTime:v=>{now=v;},finish:faces=>resolve(faces),counts:()=>({init,released,detects})};
}
test('capture admission prevents new initialization and detection',async()=>{
  const f=fixture();f.setIdle(false);
  assert.equal(await f.service.begin(),false);
  assert.equal(await f.service.detect({}),null);
  assert.deepEqual(f.counts(),{init:0,released:0,detects:0});
});
test('invalidated native call remains owned until actual completion',async()=>{
  const f=fixture();await f.service.begin();
  const pending=f.service.detect({});f.service.invalidate();
  assert.equal(await f.service.detect({}),null);
  await assert.rejects(f.service.end(),/VISION_IN_FLIGHT/);
  assert.equal(f.counts().released,0);
  f.finish([]);assert.equal(await pending,null);
  await f.service.end();assert.equal(f.counts().released,1);
});
test('new capture invalidates late result and prevents next CV submission',async()=>{
  const f=fixture();await f.service.begin();const pending=f.service.detect({});
  f.setIdle(false);f.setReleaseAllowed(false);f.finish([]);assert.equal(await pending,null);
  assert.equal(await f.service.detect({}),null);assert.equal(f.counts().detects,1);
  await f.service.end();assert.equal(f.counts().released,0,'late optional teardown cannot release the live guide');
});
test('disposing a viewing page releases its batch after the native call completes',async()=>{
  const f=fixture();await f.service.begin();const pending=f.service.detect({});
  f.setIdle(false);f.service.invalidate();f.finish([]);assert.equal(await pending,null);
  await f.service.end();assert.equal(f.counts().released,1);
});
test('batch reserves finite resources: 16 calls and soft deadline',async()=>{
  const f=fixture();await f.service.begin();
  for(let i=0;i<16;i++){const p=f.service.detect({});f.finish([]);await p;}
  assert.equal(await f.service.detect({}),null);assert.equal(f.counts().detects,16);
  await f.service.end();await f.service.begin();f.setTime(8100);
  assert.equal(await f.service.detect({}),null);
});
test('native semantics remain fixed and unavailable angles remain unknown',async()=>{
  const f=fixture();await f.service.begin();const p=f.service.detect({});
  f.finish([{probability:.97,rect:{left:10,top:20,width:120,height:150},pose:{yaw:NaN,pitch:7,roll:-3},points:[{x:55,y:40},{x:25,y:43},{x:40,y:70},{x:60,y:95},{x:20,y:92}]}]);
  const result=await p;
  assert.equal(result[0].yaw,null);assert.equal(result[0].block,null);
  assert.equal(result[0].points[0].x,55);assert.equal(result[0].points[1].x,25);
  assert.equal(result[0].probability,.97);
});
test('separate optional consumers cannot initialize overlapping native batches',async()=>{
  let init=0,release=0;
  const context=vm.createContext({faceDetector:{init:async()=>{init++;return true;},release:async()=>{release++;}},canIUse:()=>true,Date:{now:()=>0}});
  vm.runInContext(code,context);
  const a=new context.Service(()=>true),b=new context.Service(()=>true);
  assert.equal(await a.begin(),true);assert.equal(await b.begin(),false);assert.equal(init,1);
  await a.end();assert.equal(release,1);assert.equal(await b.begin(),true);await b.end();
});
