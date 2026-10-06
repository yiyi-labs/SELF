import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { transformSync } from 'esbuild';

const read=name=>readFileSync(new URL('../../entry/src/main/ets/services/'+name+'.ets',import.meta.url),'utf8').replace(/^import .*;\r?\n/gm,'').replace(/export /g,'');
const code=transformSync(read('CaptureReferenceRepository')+'\n'+read('LocalFaceGuide')+'\nglobalThis.Repository=CaptureReferenceRepository;globalThis.Guide=LocalFaceGuide;',{loader:'ts'}).code;
const source=(id,capture='capture-A')=>JSON.stringify({captureId:capture,frameKey:capture+'/rear/world-1/'+id,
  imageTimestampNs:id,poseRaw7:[0,0,0,1,Number(id.slice(-2)),5,6],imageState:'not-committed'});
function fixture(){
  let now=1000;const writes=[],inflight=[];
  const native={arCamera:async text=>{writes.push(JSON.parse(text));return {json:'{}'};},camera:async(text)=>{
    const request=JSON.parse(text);if(request.op!=='frame')return {json:'{}'};
    return new Promise(resolve=>inflight.push({request,finish:()=>resolve({json:JSON.stringify({faces:[{confidence:.9,x:.1,y:.1,width:.2,height:.3,landmarks:[]}],rawFaces:1})})}));
  }};
  const pixel={rotate:async()=>{},getImageInfo:async()=>({size:{width:640,height:480}}),scale:async()=>{},readPixelsToBuffer:async()=>{},release:async()=>{}};
  const context=vm.createContext({native,Date:{now:()=>now},console:{info:()=>{}},deviceInfo:{productModel:'test'},
    image:{PixelMapFormat:{RGBA_8888:3,NV21:1003},createPixelMap:async()=>pixel},faceDetector:{init:async()=>false,release:async()=>{}},
    FaceAnchorTracker:class{reset(){}update(faces){return faces[0];}}});
  vm.runInContext(code,context);
  return {context,writes,inflight,setTime:n=>{now=n;},guide:new context.Guide()};
}
const tick=()=>new Promise(r=>setImmediate(r));
test('actual LocalFaceGuide delayed A callback retains A snapshot after B is dispatched',async()=>{
  const f=fixture();const a=f.guide.consumeBytes(new ArrayBuffer(640*480*1.5),640,480,0,source('9007199254740993'));
  await tick();f.setTime(1200);const b=f.guide.consumeBytes(new ArrayBuffer(640*480*1.5),640,480,0,source('9007199254740994'));
  await tick();f.inflight[0].finish();await a;f.inflight[1].finish();await b;await tick();
  assert.equal(f.writes.length,2);
  assert.equal(f.writes[0].evidence.source.imageTimestampNs,'9007199254740993');
  assert.equal(f.writes[0].evidence.source.poseRaw7[4],93);
  assert.equal(f.writes[1].evidence.source.poseRaw7[4],94);
  assert.equal(f.writes[0].evidence.observation[0].sampleAt,undefined,'raw measurement precedes UI mutations');
});
test('actual analysis callback rejects out-of-order A rather than attaching it to B',async()=>{
  const f=fixture();const a=f.guide.consumeBytes(new ArrayBuffer(8),640,480,0,source('1001'));
  await tick();f.setTime(1200);const b=f.guide.consumeBytes(new ArrayBuffer(8),640,480,0,source('1002'));
  await tick();f.inflight[1].finish();await b;f.inflight[0].finish();await a;await tick();
  assert.deepEqual(f.writes.map(x=>x.evidence.source.imageTimestampNs),['1002']);
});
test('actual analysis callback rejects cross-capture result',async()=>{
  const f=fixture();const a=f.guide.consumeBytes(new ArrayBuffer(8),640,480,0,source('1001'));
  await tick();f.setTime(1200);const b=f.guide.consumeBytes(new ArrayBuffer(8),640,480,0,source('1002','capture-B'));
  await tick();f.inflight[0].finish();await a;f.inflight[1].finish();await b;await tick();
  assert.deepEqual(f.writes.map(x=>x.evidence.source.captureId),['capture-B']);
});
test('actual guide cancellation rejects in-flight raw callback',async()=>{
  const f=fixture();const a=f.guide.consumeBytes(new ArrayBuffer(8),640,480,0,source('1001'));
  await tick();const stopped=f.guide.stop();f.inflight[0].finish();await a;await stopped;await tick();assert.equal(f.writes.length,0);
});
test('repository preserves source identity through JSON disk round trip, rejects stale tickets',async()=>{
  const f=fixture(),out=[];const r=new f.context.Repository(async value=>out.push(JSON.parse(JSON.stringify(value))));
  const ticket=r.bind(source('9007199254740993'));
  r.record(ticket,'raw',{nose:{x:4,y:5}},640,480,480,640,90);await tick();
  assert.equal(out[0].evidence.source.imageTimestampNs,'9007199254740993');
  f.setTime(7000);r.record(r.bind(source('1002')),'raw',{},1,1,1,1,0);
  const stale=r.bind(source('1003'));f.setTime(14000);r.record(stale,'raw',{},1,1,1,1,0);
  assert.equal(r.rejected,1);
});
test('bounded optional queue drops exactly without backpressure or pixels',async()=>{
  const f=fixture();let release;
  const r=new f.context.Repository(()=>new Promise(resolve=>{release=resolve;}));
  for(let i=0;i<200;i++)r.record(r.bind(source(String(1000+i))),'raw',{count:1},1,1,1,1,0);
  assert.equal(r.highWater,128);assert.equal(r.dropped,71);r.cancel();assert.equal(r.dropped,199);release();await tick();
});
test('a retired capture cannot become current again through a late queued input',()=>{
  const f=fixture(),r=new f.context.Repository(async()=>{});
  r.bind(source('1001','A'));r.bind(source('1002','B'));
  assert.equal(r.bind(source('1003','A')),undefined);assert.equal(r.rejected,1);
});

const geometryCode=transformSync(read('PortraitSourcePreparation')+'\nglobalThis.detectorToRaw=detectorToRaw;',{loader:'ts'}).code;
test('all rectangle corners and landmark identities invert rotation and resize',()=>{
  const c=vm.createContext({});vm.runInContext(geometryCode,c);
  for(const rotation of [0,90,180,270])for(const p of [{x:10,y:20},{x:210,y:20},{x:210,y:260},{x:10,y:260}]){
    const w=1440,h=1080,quarter=rotation===90||rotation===270,dw=(quarter?h:w)/2,dh=(quarter?w:h)/2;
    let q=rotation===90?{x:h-p.y,y:p.x}:rotation===180?{x:w-p.x,y:h-p.y}:rotation===270?{x:p.y,y:w-p.x}:p;
    const result=c.detectorToRaw({x:q.x/2,y:q.y/2},w,h,rotation,dw,dh);
    assert.equal(result.x,p.x);assert.equal(result.y,p.y);
  }
});
