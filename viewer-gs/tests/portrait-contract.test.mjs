// Gesture freeze + render-contract regressions (task §9A). The freeze tests
// hash the exact main.js gesture regions so any accidental interaction change
// fails loudly; the contract tests pin the new localization semantics.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  pixelFromNdc,ndcFromPixel,ROW_ORDER_TOP_DOWN,ROW_ORDER_BOTTOM_UP,
  decodeVendorLandmarks,VENDOR_LAYOUT_ID,computeCloseInView,consensusTriangulate,
  dot,norm,add,scale
} from '../portrait-camera-math.js';

const mainSource=readFileSync(new URL('../main.js',import.meta.url),'utf8').replace(/\r\n/g,'\n');
const region=(start,end)=>{
  const a=mainSource.indexOf(start);
  assert.ok(a>=0,`missing ${start}`);
  const b=mainSource.indexOf(end,a);
  assert.ok(b>a,`missing ${end}`);
  return mainSource.slice(a,b);
};
const sha=text=>createHash('sha256').update(text).digest('hex').slice(0,16);

// Frozen baselines recorded 2026-10-06 after the whitelisted dimension fix.
const FROZEN={
  'two-finger-state':'5526f4cafd3d6582',
  'update-loop':'065a275bc5d5a343',
  'pointer-handlers':'4bab41aca35845e9',
  'front-command':'1044136f2f2520e2',
};
for(const [name,expected] of Object.entries(FROZEN)){
  test(`gesture freeze: ${name} unchanged (${expected})`,()=>{
    const bounds={
      'two-finger-state':["const movePointers=new Map();let twoFinger=null;","const update=(dt=1/60)"],
      'update-loop':["const update=(dt=1/60)","app.on('update',update)"],
      'pointer-handlers':["canvas.addEventListener('pointerdown'","command=payload=>{"],
      'front-command':["command=payload=>{","if(payload.action==='VIEW_SNAPSHOT')"],
    }[name];
    assert.equal(sha(region(...bounds)),expected);
  });
}

// Whitelisted dimension fix is present and correct: both clampRadius inputs
// are world lengths (zoom*radius), never a bare multiplier.
test('whitelist: portrait2 radius clamp passes world lengths',()=>{
  assert.ok(mainSource.includes('clampRadius(zoom*radius,zoom*radius'),
    'clamp must pass world lengths on both inputs');
});

// --- render-contract math ---
test('pixel/ndc adapters round-trip under both row orders',()=>{
  for(const order of [ROW_ORDER_TOP_DOWN,ROW_ORDER_BOTTOM_UP]){
    const [px,py]=pixelFromNdc(.37,-.22,720,720,order);
    const [nx,ny]=ndcFromPixel(px,py,720,720,order);
    assert.ok(Math.abs(nx-.37)<1e-9&&Math.abs(ny+.22)<1e-9);
    assert.ok(px>=0&&px<720&&py>=0&&py<720);
  }
  // The two orders are mirror images vertically.
  const [x1,y1]=pixelFromNdc(0,1,100,100,ROW_ORDER_TOP_DOWN);
  const [x2,y2]=pixelFromNdc(0,1,100,100,ROW_ORDER_BOTTOM_UP);
  assert.equal(y1,0);assert.equal(y2,100);
});

// --- vendor landmark semantics: identity from index, NEVER re-sorted ---
test('vendor layout: fixed identity mapping, upside-down face REJECTED not renamed',()=>{
  // Upright near-frontal face, vendor order [eyeL,eyeR,nose,mouthL,mouthR].
  const upright=[ // already normalized coordinates
    {x:.40,y:.35},{x:.55,y:.35},{x:.475,y:.47},{x:.44,y:.56},{x:.51,y:.56}
  ];
  const ok=decodeVendorLandmarks(upright,720,720);
  assert.ok(!ok.reject,ok.reject);
  assert.equal(Math.round(ok.EL.x),Math.round(.40*720)); // identity preserved
  assert.equal(Math.round(ok.ER.x),Math.round(.55*720));
  assert.equal(Math.round(ok.N.x),Math.round(.475*720));
  // The SAME physical face rendered upside-down: eyes now BELOW mouth. The
  // decoder must reject the view, never hand back "eyes" that are mouth pairs.
  const inverted=upright.map(p=>({x:p.x,y:1-p.y}));
  const bad=decodeVendorLandmarks(inverted,720,720);
  assert.equal(bad.reject,'not-upright');
  // Extreme roll: swapped-x eyes must reject as well.
  const rolled=[
    {x:.55,y:.35},{x:.40,y:.35},{x:.475,y:.47},{x:.44,y:.56},{x:.51,y:.56}
  ];
  assert.equal(decodeVendorLandmarks(rolled,720,720).reject,'eye-order');
  assert.equal(VENDOR_LAYOUT_ID.includes('yunet-5'),true);
});

// --- close-in direction ---
test('close-in keeps facing the subject (dot(forward,dir)>0.99)',()=>{
  const camPos=[1,0.2,2],dir=norm([-1,-0.1,-2]);
  for(const dist of [.05,.3,2]){
    const {pos,target}=computeCloseInView(camPos,dir,dist);
    const forward=norm(add(target,scale(pos,-1)));
    assert.ok(dot(forward,dir)>0.99,`dist ${dist}: dot=${dot(forward,dir)}`);
    assert.ok(Math.abs(Math.hypot(...add(pos,scale(camPos,-1)))-dist)<1e-9);
  }
});

// --- consensus triangulation on REAL pixel reprojection ---
function basis(forward,up){
  const right=norm([
    forward[1]*up[2]-forward[2]*up[1],
    forward[2]*up[0]-forward[0]*up[2],
    forward[0]*up[1]-forward[1]*up[0]]);
  const upCam=[
    right[1]*forward[2]-right[2]*forward[1],
    right[2]*forward[0]-right[0]*forward[2],
    right[0]*forward[1]-right[1]*forward[0]];
  return {right,upCam};
}
function pinholeProject(camPos,forward,up,fovY,width,height,rowOrder){
  const {right,upCam}=basis(forward,up);
  const fy=(height/2)/Math.tan(fovY*Math.PI/360);
  return X=>{
    const rel=add(X,scale(camPos,-1));
    const depth=dot(rel,forward);
    if(!(depth>1e-6))return {front:false};
    const px=width/2+dot(rel,right)/depth*fy;
    const py=rowOrder===ROW_ORDER_TOP_DOWN?height/2-dot(rel,upCam)/depth*fy
      :height/2+dot(rel,upCam)/depth*fy;
    return {px,py,front:true};
  };
}
function view(camPos,X,fovY=60,width=720,height=720,rowOrder=ROW_ORDER_TOP_DOWN){
  const forward=norm(add(X,scale(camPos,-1)));
  const {right,upCam}=basis(forward,[0,1,0]);
  const fy=(height/2)/Math.tan(fovY*Math.PI/360);
  const project=pinholeProject(camPos,forward,[0,1,0],fovY,width,height,rowOrder);
  const p=project(X);
  const sx=(p.px-width/2)/fy,sy=(p.py<height/2?1:-1)*0+ (rowOrder===ROW_ORDER_TOP_DOWN?-(p.py-height/2)/fy:(p.py-height/2)/fy);
  const dirCam=[sx,sy,-1];
  const dir=norm([
    right[0]*dirCam[0]+upCam[0]*dirCam[1]-forward[0]*dirCam[2],
    right[1]*dirCam[0]+upCam[1]*dirCam[1]-forward[1]*dirCam[2],
    right[2]*dirCam[0]+upCam[2]*dirCam[1]-forward[2]*dirCam[2]]);
  return {camPos,pixel:[p.px,p.py],dir,faceWidthPx:200,project};
}

test('consensus triangulation recovers X from real pixel projections with noise',()=>{
  const X=[0.13,-0.05,0.4];
  const views=[[0,0,1],[0.6,0.1,0.9],[-0.55,0.05,0.85],[0.1,0.5,1.1]].map(c=>view(c,X));
  // sub-pixel landmark noise on the observed pixels
  for(const v of views){v.pixel=[v.pixel[0]+0.3,v.pixel[1]-0.2];}
  const result=consensusTriangulate(views,{minParallaxDeg:2,refinePasses:3});
  assert.ok(!result.error,result.error);
  assert.ok(result.inlierCount>=3,`inliers ${result.inlierCount}`);
  const err=Math.hypot(...add(result.point,scale(X,-1)));
  assert.ok(err<0.02,`recovered err ${err}`);
  assert.ok(result.medianPx<=2,`medianPx ${result.medianPx}`);
});

test('near-duplicate view does not break the valid baseline',()=>{
  const X=[0.1,0,0.5];
  const views=[view([0,0,1],X),view([0.6,0.1,0.9],X),view([-0.55,0.05,0.85],X),
    view([0.6+1e-5,0.1+1e-5,0.9+1e-5],X)]; // near-duplicate exposure
  const result=consensusTriangulate(views,{minParallaxDeg:2,refinePasses:2});
  assert.ok(!result.error,result.error);
  assert.ok(Math.hypot(...add(result.point,scale(X,-1)))<0.05);
  assert.equal(result.views,3,'duplicate dropped');
});

test('all-parallel views rejected as no-parallax, not fake depth',()=>{
  const views=[0,1,2].map(i=>({camPos:[i*5,0,0],dir:[0,0,-1],pixel:[360,360],faceWidthPx:200,
    project:()=>({px:360,py:360,front:true})}));
  assert.equal(consensusTriangulate(views,{minParallaxDeg:2}).error,'no-parallax-pair');
});
