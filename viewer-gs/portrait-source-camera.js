// API26 device contract: 17 same-exposure AR/input poses and a refined PLY
// render verify Xc=R*Xw+t. PLY loader/entity are identity; CV axes are R/D/F.
export const SOURCE_CAMERA_ADAPTER='hms26-w2c-cv-resize-v1';
export function sourceCamera(reference,assetHash){
  const s=reference?.candidate?.source,c=reference?.candidate?.refined;
  if(!s||!c||s.imageTimestampNs!==c.timestampNs||s.imageState!=='committed')throw Error('SOURCE_IDENTITY_UNKNOWN');
  const finite=(v,n)=>Array.isArray(v)&&v.length===n&&v.every(Number.isFinite);
  if(!finite(c.K,4)||!finite(c.D,8)||c.D.some(x=>x!==0)||!finite(c.position,3)||!finite(c.quatXYZW,4))throw Error('SOURCE_CALIBRATION_UNKNOWN');
  if(s.rawToGuideRotationCW!==90||s.calibrationWidth!==s.imageHeight||s.calibrationHeight!==s.imageWidth||
    !(c.width>0&&c.height>0)||Math.abs(c.width/c.height-s.calibrationWidth/s.calibrationHeight)>1e-6)throw Error('SOURCE_PIXEL_CONTRACT_UNKNOWN');
  const [x,y,z,w]=c.quatXYZW;
  if(Math.abs(x*x+y*y+z*z+w*w-1)>.001||c.K[0]<=0||c.K[1]<=0)throw Error('SOURCE_POSE_INVALID');
  const R=[[1-2*(y*y+z*z),2*(x*y-z*w),2*(x*z+y*w)],
    [2*(x*y+z*w),1-2*(x*x+z*z),2*(y*z-x*w)],
    [2*(x*z-y*w),2*(y*z+x*w),1-2*(x*x+y*y)]];
  const pos=[0,1,2].map(i=>-R.reduce((sum,row,j)=>sum+row[i]*c.position[j],0));
  const forward=R[2].slice(),up=R[1].map(v=>-v);
  return {pos,target:pos.map((v,i)=>v+forward[i]),up,forward,K:c.K.slice(),width:c.width,height:c.height,
    aspect:c.width/c.height,frameKey:s.frameKey,refinedIndex:c.sdkFrameIndex,assetHash,
    expectedPoints:reference.face.points.map(p=>[p.x*c.width/reference.detectorWidth,p.y*c.height/reference.detectorHeight]),
    faceWidth:reference.face.width*c.width/reference.detectorWidth,
    project(X){const a=R.map((row,i)=>row.reduce((sum,v,j)=>sum+v*X[j],c.position[i]));
      return {front:a[2]>0,px:c.K[0]*a[0]/a[2]+c.K[2],py:c.K[1]*a[1]/a[2]+c.K[3]};}};
}
