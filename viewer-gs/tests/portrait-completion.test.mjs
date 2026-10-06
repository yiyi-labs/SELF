import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {transformSync} from 'esbuild';
const source=readFileSync(new URL('../../entry/src/main/ets/services/LocalReconstructionService.ets',import.meta.url),'utf8')
  .replace(/^import .*;\r?\n/gm,'').replace(/export /g,'');
const code=transformSync(source+'\nglobalThis.Service=LocalReconstructionService;',{loader:'ts'}).code;
function fixture(){
  const events=[],files=new Map();let release;
  class Client {currentJobId(){return this.id||'';}id='capture';async close(){events.push('close');await new Promise(r=>{release=r;});this.id='';}async request(){return {state:'building'};}}
  const context=vm.createContext({ReconstructionClient:Client,console:{info(){},warn(){},error(){}},Date,JSON,
    preparePortraitSources:async(ctx,id,idle)=>{assert.equal(idle(),true);events.push('vision:'+id);},
    fs:{OpenMode:{},openSync:path=>({fd:path}),writeSync:(fd,text)=>files.set(fd,text),closeSync(){},renameSync:(a,b)=>files.set(b,files.get(a))}});
  vm.runInContext(code,context);const service=new context.Service();service.jobId='capture';service.activeBuild={jobId:'capture',pkgDir:'/files/capture-packages/capture'};service.packageState='SEALED';
  return {service,events,files,finish:()=>release()};
}
test('completion awaits the real owner release before source analysis even while build ownership remains',async()=>{
  const f=fixture(),p=f.service.prepareCompletedPortrait({filesDir:'/files'},'capture');
  assert.deepEqual(f.events,['close']);assert.equal(f.service.isPortraitAnalysisIdle(),false);
  f.finish();await p;assert.deepEqual(f.events,['close','vision:capture']);
  const report=JSON.parse(f.files.get('/files/models/capture/portrait.preparation.json'));
  assert.equal(JSON.parse(report.stages.at(-1)).stage,'SOURCE_PREPARATION_FINISHED');
});
test('capture started during release retains priority and cannot be cleared by old completion',async()=>{
  const f=fixture(),p=f.service.prepareCompletedPortrait({filesDir:'/files'},'capture');
  f.service.setPortraitCaptureIntent(true);f.finish();await p;
  assert.deepEqual(f.events,['close']);assert.equal(f.service.isPortraitAnalysisIdle(),false);
});
test('release failure remains optional and never starts vision or asserts readiness',async()=>{
  const f=fixture();f.service.closeOwnedSession=async()=>{throw Error('destroy failed');};
  await f.service.prepareCompletedPortrait({filesDir:'/files'},'capture');assert.deepEqual(f.events,[]);
  const report=JSON.parse(f.files.get('/files/models/capture/portrait.preparation.json'));
  assert.match(JSON.parse(report.stages.at(-1)).stage,/OPTIONAL_FAILED/);assert.equal(f.service.isPortraitAnalysisIdle(),false);
});
