// Pure math for the portrait camera: rays, triangulation, face basis, head
// envelope, opening-distance fit and gesture deltas. No engine, no DOM — the
// automated tests in tests/portrait-camera-math.test.mjs exercise every rule
// the task book fixes (orbit rig, pan deltas, fit invariance, radius limits).

export const add=(a,b)=>[a[0]+b[0],a[1]+b[1],a[2]+b[2]];
export const sub=(a,b)=>[a[0]-b[0],a[1]-b[1],a[2]-b[2]];
export const scale=(a,k)=>[a[0]*k,a[1]*k,a[2]*k];
export const dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
export const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
export const len=a=>Math.hypot(a[0],a[1],a[2]);
export const norm=a=>{const n=len(a);return [a[0]/n,a[1]/n,a[2]/n];};
export const dist=(a,b)=>len(sub(a,b));
const finite=v=>v.every(Number.isFinite);

/** Rodrigues rotation of vector v around unit axis a by angle t (radians). */
export const rotate=(v,a,t)=>{const c=Math.cos(t),s=Math.sin(t),d=dot(v,a);
  return [v[0]*c+(a[1]*v[2]-a[2]*v[1])*s+a[0]*d*(1-c),
    v[1]*c+(a[2]*v[0]-a[0]*v[2])*s+a[1]*d*(1-c),
    v[2]*c+(a[0]*v[1]-a[1]*v[0])*s+a[2]*d*(1-c)];};

/**
 * Camera basis from position + look target + reference up (Gram-Schmidt).
 * forward points from pos toward target; right = forward x up; upCam = right x forward.
 */
export function lookAtBasis(pos,target,up){
  const forward=norm(sub(target,pos));
  let right=cross(forward,up);
  if(len(right)<1e-6)return null; // looking along up: degenerate
  right=norm(right);
  const upCam=cross(right,forward);
  return {pos:[...pos],forward,right,upCam};
}

/**
 * World ray through a pixel. px/px are top-left origin pixels within
 * width x height (CSS pixels or buffer pixels — only the ratio matters).
 */
export function rayFromPixel(basis,fovY,aspect,width,height,px,py){
  const th=Math.tan(fovY*Math.PI/360);
  const ndcX=(px/width)*2-1, ndcY=1-(py/height)*2;
  const dir=norm(add(add(scale(basis.right,ndcX*th*aspect),scale(basis.upCam,ndcY*th)),basis.forward));
  return {origin:[...basis.pos],dir};
}

/** Project a world point: pixel coords + depth (positive in front of camera). */
export function projectPoint(basis,fovY,aspect,width,height,p){
  const rel=sub(p,basis.pos);
  const depth=dot(rel,basis.forward);
  if(depth<=0)return {x:0,y:0,depth,behind:true};
  const th=Math.tan(fovY*Math.PI/360);
  const x=(dot(rel,basis.right)/(th*aspect*depth)*.5+.5)*width;
  const y=(.5-dot(rel,basis.upCam)/(th*depth)*.5)*height;
  return {x,y,depth,behind:false};
}

/** Solve 3x3 A x = b (row-major 9 + 3). Returns null when ill-conditioned. */
export function solveLinear3(A,b){
  const m=[[A[0],A[1],A[2],b[0]],[A[3],A[4],A[5],b[1]],[A[6],A[7],A[8],b[2]]];
  const n=3;
  for(let col=0;col<n;col++){
    let pivot=col;
    for(let row=col+1;row<n;row++)if(Math.abs(m[row][col])>Math.abs(m[pivot][col]))pivot=row;
    if(Math.abs(m[pivot][col])<1e-9)return null;
    [m[col],m[pivot]]=[m[pivot],m[col]];
    for(let row=0;row<n;row++){
      if(row===col)continue;
      const f=m[row][col]/m[col][col];
      for(let k=col;k<=n;k++)m[row][k]-=f*m[col][k];
    }
  }
  const x=[0,1,2].map(row=>m[row][n]/m[row][row]);
  return finite(x)?x:null;
}

const pointToRay=(p,obs)=>{const rel=sub(p,obs.origin);const along=dot(rel,obs.dir);
  const perp=sub(rel,scale(obs.dir,along));return len(perp);};

/**
 * Multi-view triangulation by minimising sum w_i ||(I - d_i d_i^T)(X - C_i)||^2
 * (DLT on the point-to-ray residuals) with a few Huber reweighting passes.
 * observations: [{origin:[x,y,z], dir:[unit]}]. Rejects thin geometry
 * (parallel rays, tiny ray angles) instead of inventing depth.
 */
export function triangulatePoint(observations,{minRayAngleDeg=2,huberPasses=3}={}){
  const obs=observations.filter(o=>finite(o.origin)&&finite(o.dir)&&len(o.dir)>1e-9);
  if(obs.length<2)return {error:'need-two-views'};
  let minAngle=180;
  for(let i=0;i<obs.length;i++)for(let j=i+1;j<obs.length;j++){
    const c=Math.min(1,Math.max(-1,dot(obs[i].dir,obs[j].dir)));
    minAngle=Math.min(minAngle,Math.acos(c)*180/Math.PI);
  }
  if(minAngle<minRayAngleDeg)return {error:'parallax',minRayAngleDeg:minAngle};
  let weights=obs.map(()=>1),point=null;
  for(let pass=0;pass<=huberPasses;pass++){
    // A = sum w (I - d d^T), b = sum w (I - d d^T) C
    const A=[0,0,0,0,0,0,0,0,0],b=[0,0,0];
    obs.forEach((o,i)=>{
      const w=weights[i];
      const M=[1-o.dir[0]*o.dir[0],-o.dir[0]*o.dir[1],-o.dir[0]*o.dir[2],
        -o.dir[1]*o.dir[0],1-o.dir[1]*o.dir[1],-o.dir[1]*o.dir[2],
        -o.dir[2]*o.dir[0],-o.dir[2]*o.dir[1],1-o.dir[2]*o.dir[2]];
      for(let r=0;r<3;r++){
        for(let c=0;c<3;c++)A[r*3+c]+=w*M[r*3+c];
        b[r]+=w*(M[r*3+0]*o.origin[0]+M[r*3+1]*o.origin[1]+M[r*3+2]*o.origin[2]);
      }
    });
    const x=solveLinear3(A,b);
    if(!x)return {error:'degenerate-system'};
    point=x;
    const residuals=obs.map(o=>pointToRay(x,o));
    // Huber: scale from median residual; below the knee keep weight 1.
    const sorted=[...residuals].sort((p,q)=>p-q);
    const scale=Math.max(1e-9,sorted[Math.floor(sorted.length/2)]*1.4826);
    const delta=Math.max(1.0001*scale,1e-9);
    weights=residuals.map(r=>r<=delta?1:delta/r);
  }
  const residuals=obs.map(o=>pointToRay(point,o));
  const sortedR=[...residuals].sort((p,q)=>p-q);
  return {point,residuals,
    medianResidual:sortedR[Math.floor(sortedR.length/2)],
    p90Residual:sortedR[Math.min(sortedR.length-1,Math.floor(sortedR.length*.9))],
    minRayAngleDeg:minAngle};
}

/**
 * Face basis from 3D landmarks (order-free at the caller: pass left/right
 * consistently; handedness is verified by the caller against the reference
 * camera side and the nose offset).
 */
export function faceBasis(EL,ER,ML,MR){
  const E=scale(add(EL,ER),.5), M=scale(add(ML,MR),.5), D=dist(ER,EL);
  if(!(D>1e-9))return null;
  const X=norm(sub(ER,EL));
  const em=sub(E,M);
  const U=norm(sub(em,scale(X,dot(em,X))));
  if(len(sub(em,scale(X,dot(em,X))))<=D*1e-4)return null;
  const F=norm(cross(X,U));
  return {E,M,D,X,U,F};
}

const voxelKey=(x,y,z)=>x+'|'+y+'|'+z;

/**
 * Head navigation envelope: voxelise the sampled cloud inside the loose
 * basis-relative bounds (one vote per voxel), keep the 6-connected component
 * that contains the landmark seed voxels, take robust 5%/95% axis ranges.
 * Walls and clothing that fall inside the loose box but are not connected to
 * the face surface are excluded by construction.
 */
export function headEnvelope(points,basis,loose,voxelSize,seeds){
  // basis coordinates: origin at E, axes X/U/F (unit).
  const toLocal=p=>{const r=sub(p,basis.E);
    return [dot(r,basis.X),dot(r,basis.U),dot(r,basis.F)];};
  const voxels=new Map(); // key -> {c:[world center], n:votes}
  const inBounds=l=>l[0]>=loose.xMin&&l[0]<=loose.xMax&&l[1]>=loose.uMin&&l[1]<=loose.uMax&&l[2]>=loose.fMin&&l[2]<=loose.fMax;
  for(const p of points){
    const l=toLocal(p);
    if(!inBounds(l))continue;
    const k=voxelKey(Math.floor(l[0]/voxelSize),Math.floor(l[1]/voxelSize),Math.floor(l[2]/voxelSize));
    const cell=voxels.get(k);
    if(cell)cell.n++;
    else voxels.set(k,{c:add(basis.E,add(scale(basis.X,(Math.floor(l[0]/voxelSize)+.5)*voxelSize),
      add(scale(basis.U,(Math.floor(l[1]/voxelSize)+.5)*voxelSize),scale(basis.F,(Math.floor(l[2]/voxelSize)+.5)*voxelSize)))),n:1});
  }
  if(voxels.size<8)return {error:'sparse'};
  const seedKeys=new Set();
  for(const s of seeds){const l=toLocal(s);
    if(inBounds(l))seedKeys.add(voxelKey(Math.floor(l[0]/voxelSize),Math.floor(l[1]/voxelSize),Math.floor(l[2]/voxelSize)));}
  if(seedKeys.size===0)return {error:'no-seed-support'};
  // BFS from any seed voxel that exists in the cloud (face surface must be
  // supported by the model itself).
  let start=null;
  for(const k of seedKeys)if(voxels.has(k)){start=k;break;}
  if(!start)return {error:'seed-outside-cloud'};
  const seen=new Set([start]),queue=[start];
  const neighbours=k=>{const [x,y,z]=k.split('|').map(Number);
    const out=[];
    for(let dx=-1;dx<=1;dx++)for(let dy=-1;dy<=1;dy++)for(let dz=-1;dz<=1;dz++){
      if(Math.abs(dx)+Math.abs(dy)+Math.abs(dz)!==1)continue; // 6-adjacency
      out.push(voxelKey(x+dx,y+dy,z+dz));
    }
    return out;};
  while(queue.length){
    const k=queue.pop();
    for(const nk of neighbours(k))if(!seen.has(nk)&&voxels.has(nk)){seen.add(nk);queue.push(nk);}
  }
  const locals=[];
  for(const k of seen){const cell=voxels.get(k);
    const l=toLocal(cell.c);
    locals.push(l);}
  if(locals.length<8)return {error:'thin-support'};
  const axis=(idx)=>locals.map(l=>l[idx]).sort((a,b)=>a-b);
  const q=(sorted,frac)=>sorted[Math.min(sorted.length-1,Math.floor(sorted.length*frac))];
  const range=(idx)=>{const s=axis(idx);
    return {low:q(s,.05),high:q(s,.95)};};
  const rx=range(0),ru=range(1),rf=range(2);
  const centerLocal=[(rx.low+rx.high)/2,(ru.low+ru.high)/2,(rf.low+rf.high)/2];
  const center=add(basis.E,add(scale(basis.X,centerLocal[0]),
    add(scale(basis.U,centerLocal[1]),scale(basis.F,centerLocal[2]))));
  return {center,
    half:{x:(rx.high-rx.low)/2+voxelSize/2,u:(ru.high-ru.low)/2+voxelSize/2,f:(rf.high-rf.low)/2+voxelSize/2},
    low:{x:rx.low,u:ru.low,f:rf.low},high:{x:rx.high,u:ru.high,f:rf.high},
    supportVoxels:seen.size,voxelSize};
}

/** Conservative bounding sphere of the basis-aligned envelope box. */
export function envelopeSphere(center,half){
  return {center:[...center],radius:Math.max(half.x,half.u,half.f)};
}

/**
 * Ray/sphere intersection. Returns {inside, t0, t1} (t along dir, t0<=t1);
 * null when the ray misses or the whole sphere sits behind the origin.
 */
export function raySphere(origin,dir,center,radius){
  const oc=sub(origin,center);
  const b=dot(oc,dir), c=dot(oc,oc)-radius*radius;
  const disc=b*b-c;
  if(disc<0)return null;
  const s=Math.sqrt(disc);
  const t0=-b-s,t1=-b+s;
  if(c>=0&&t1<=0)return null; // outside and pointing away
  return {inside:c<0,t0,t1};
}

/**
 * Continuous safe radius interval. The camera may not travel through the head
 * envelope: when the pivot sits inside the sphere the minimum radius is the
 * exit distance plus margin; when the pivot is outside and the view ray
 * crosses the head there are two legal intervals and we keep the one that
 * contains `current` (no teleporting to the far side, no snapping back).
 */
export function safeRadiusRange(pivot,viewDir,sphere,margin,absFloor,rMax){
  const hit=raySphere(pivot,viewDir,sphere.center,sphere.radius);
  if(!hit)return {min:absFloor,max:rMax};
  if(hit.inside)return {min:Math.min(rMax,Math.max(absFloor,hit.t1+margin)),max:rMax};
  if(hit.t1<=0)return {min:absFloor,max:rMax}; // sphere entirely behind pivot
  if(hit.t0<=0)return {min:Math.min(rMax,hit.t1+margin),max:rMax}; // pivot on surface: treat as inside
  const nearMax=Math.max(absFloor,hit.t0-margin);
  const farMin=Math.min(rMax,hit.t1+margin);
  // Choose by which side is closer to a nominal "outside head" reference: the
  // caller passes current; we expose both intervals and let clampRadius keep
  // the containing one.
  return {min:absFloor,max:rMax,intervals:[[absFloor,nearMax],[farMin,rMax]]};
}

/** Clamp r into the legal interval that contains current (continuous). */
export function clampRadius(r,current,pivot,viewDir,sphere,margin,absFloor,rMax){
  const range=safeRadiusRange(pivot,viewDir,sphere,margin,absFloor,rMax);
  if(!range.intervals)return Math.min(range.max,Math.max(range.min,r));
  let best=null;
  for(const [lo,hi] of range.intervals){
    if(hi<lo)continue;
    if(current>=lo&&current<=hi)return Math.min(hi,Math.max(lo,r));
    const cand=Math.min(hi,Math.max(lo,r));
    if(best===null||Math.abs(cand-current)<Math.abs(best-current))best=cand;
  }
  return best??Math.min(rMax,Math.max(absFloor,r));
}

/**
 * Opening distance by real projection: camera at pivot + front*r looking at
 * pivot with up; bisection (<=24 steps) for the nearest r where the head box
 * projects within heightFraction of the viewport height and widthFraction of
 * the width while staying in front of the near margin. Model scale cancels:
 * scaling the scene scales r and leaves the measured fractions unchanged.
 */
export function fitOpeningDistance({pivot,front,up,half,viewport,fovY=60,heightFraction=.67,widthFraction=.90,margin}){
  const corners=[];
  for(const fs of [-1,1])for(const us of [-1,1])for(const xs of [-1,1])
    corners.push(add(pivot,add(scale(front,fs*half.f),add(scale(up,us*half.u),scale(cross(up,front),xs*half.x)))));
  const headHeight=2*half.u;
  const nearMargin=margin??headHeight*.02;
  const rFloor=Math.max(headHeight*.05,nearMargin*2);
  const measure=r=>{
    const pos=add(pivot,scale(front,r));
    const basis=lookAtBasis(pos,pivot,up);
    if(!basis)return null;
    let minX=1e9,maxX=-1e9,minY=1e9,maxY=-1e9,allFront=true,minDepth=1e9;
    for(const c of corners){
      const p=projectPoint(basis,fovY,viewport.width/viewport.height,viewport.width,viewport.height,c);
      if(p.behind||p.depth<=nearMargin){allFront=false;break;}
      minDepth=Math.min(minDepth,p.depth);
      minX=Math.min(minX,p.x);maxX=Math.max(maxX,p.x);minY=Math.min(minY,p.y);maxY=Math.max(maxY,p.y);
    }
    if(!allFront)return {feasible:false};
    const hF=(maxY-minY)/viewport.height,wF=(maxX-minX)/viewport.width;
    return {feasible:hF<=heightFraction&&wF<=widthFraction,
      heightFraction:hF,widthFraction:wF,minDepth};
  };
  const seed=headHeight/(2*heightFraction*Math.tan(fovY*Math.PI/360));
  let hi=Math.max(seed,rFloor);
  let ok=null;
  for(let i=0;i<40;i++){
    ok=measure(hi);
    if(ok&&ok.feasible)break;
    hi*=2;
    if(hi>seed*1e4+1e3)return null; // never fits (degenerate extents)
  }
  if(!ok||!ok.feasible)return null;
  let lo=Math.max(rFloor,hi*.25);
  // ensure lo is infeasible (either too-close or clipped) so bisection closes on the boundary
  for(let i=0;i<8&&measure(lo)?.feasible;i++)lo*=.5;
  for(let i=0;i<24;i++){
    const mid=Math.sqrt(lo*hi);
    const m=measure(mid);
    if(m&&m.feasible)hi=mid;else lo=mid;
  }
  const finalMeasure=measure(hi);
  return {r:hi,measured:{heightFraction:finalMeasure.heightFraction,widthFraction:finalMeasure.widthFraction},
    binding:finalMeasure.widthFraction>=widthFraction-.001?'width':'height',minDepth:finalMeasure.minDepth};
}

/**
 * Two-finger pan delta: intersect the pointer rays with the plane through the
 * pivot whose normal is the logical camera forward. delta = Wprev - Wnow so
 * adding it to the pivot (and thus the camera) makes the content follow the
 * fingers. A pure pinch (unchanged centroid) yields delta 0 — zoom is
 * centre-anchored on the pivot by construction.
 */
export function twoFingerPanDelta({mPrev,mNow,camBasis,fovY,aspect,width,height,pivot}){
  const toWorld=m=>{
    const ray=rayFromPixel(camBasis,fovY,aspect,width,height,m.x,m.y);
    const denom=dot(ray.dir,camBasis.forward);
    if(Math.abs(denom)<1e-6)return null;
    const t=dot(sub(pivot,ray.origin),camBasis.forward)/denom;
    if(!Number.isFinite(t)||t<=0)return null;
    return add(ray.origin,scale(ray.dir,t));
  };
  const wPrev=toWorld(mPrev),wNow=toWorld(mNow);
  if(!wPrev||!wNow)return null;
  const delta=sub(wPrev,wNow);
  return finite(delta)?delta:null;
}

/**
 * Compose the orbit camera exactly like the controller: yaw the (pivot->camera)
 * vector around up, pitch around the derived right axis, place at radius r.
 * Returns the camera position plus the lookAt basis used for rendering.
 */
export function composeOrbitCamera(pivot,originalDir,up,yaw,pitch,r){
  const afterYaw=rotate(originalDir,up,yaw);
  const offsetDir=norm(afterYaw);
  const forward=norm(scale(offsetDir,-1));
  let right=cross(forward,up);
  if(len(right)<1e-6)right=cross(forward,[1,0,0]);
  right=norm(right);
  const pitched=rotate(afterYaw,right,pitch);
  const pos=add(pivot,scale(norm(pitched),r));
  const basis=lookAtBasis(pos,pivot,up);
  return {pos,basis,right};
}

/**
 * Classify the five detected 2D landmarks into eyes/nose/mouth without
 * trusting library point order: the nose is the point closest to the centroid
 * of all five; among the rest, the two with the smallest image y are the eyes
 * and the remaining two the mouth corners. Returns landmarks in image pixel
 * coords {EL,ER,N,ML,MR} or null when the arrangement is degenerate.
 */
export function classifyLandmarks(points,width,height){
  if(!Array.isArray(points)||points.length!==5)return null;
  const px=points.map(p=>({x:p.x*width,y:p.y*height}));
  if(px.some(p=>!Number.isFinite(p.x)||!Number.isFinite(p.y)))return null;
  const cx=px.reduce((s,p)=>s+p.x,0)/5, cy=px.reduce((s,p)=>s+p.y,0)/5;
  let nose=null,noseD=1e18;
  for(const p of px){const d=(p.x-cx)**2+(p.y-cy)**2;if(d<noseD){noseD=d;nose=p;}}
  const rest=px.filter(p=>p!==nose).sort((a,b)=>a.y-b.y);
  const eyes=rest.slice(0,2).sort((a,b)=>a.x-b.x);   // smaller y = higher in image
  const mouth=rest.slice(2).sort((a,b)=>a.x-b.x);
  const eyeSpan=Math.abs(eyes[1].x-eyes[0].x),eyeYGap=Math.abs(eyes[1].y-eyes[0].y);
  const mouthYGap=Math.abs(mouth[1].y-mouth[0].y);
  if(eyeSpan<2||eyeYGap>eyeSpan*.7||mouthYGap>eyeSpan*.7)return null; // rotated past ~45deg or noise
  if(eyes[1].y>mouth[0].y-2)return null; // eyes must sit above mouth
  return {EL:eyes[0],ER:eyes[1],N:nose,ML:mouth[0],MR:mouth[1]};
}
