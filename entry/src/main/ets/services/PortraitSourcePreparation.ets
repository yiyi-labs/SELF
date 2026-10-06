import { common } from '@kit.AbilityKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { image } from '@kit.ImageKit';
import native from 'libself_native.so';
import { HuaweiPortraitVisionService, PortraitNativeFace, PortraitFacePoint } from './HuaweiPortraitVisionService';

interface PortraitInput { captureId:string; reconstructionId:string; assetHash:string; }
interface SourceImage { file:string; format:string; w:number; h:number; bytes:number; hash:string; }
interface ExposureSource { frameKey:string; imageRef:SourceImage; rawToGuideRotationCW:number; }
interface SourceCandidate { source:ExposureSource; refined:Object; }
interface CandidateIndex { schemaVersion:number; inputVersion:string; assetHash:string; captureId:string;
  reconstructionId:string; status:string; coordinateContractId:string; candidates:SourceCandidate[]; }
interface SourceFace { candidate:SourceCandidate; face:PortraitNativeFace; detectorWidth:number; detectorHeight:number;
  rawPoints:PortraitFacePoint[]; rawBoxCorners:PortraitFacePoint[]; rawToDetector:number[]; }
interface SourceReport { schemaVersion:number; inputVersion:string; assetHash:string; captureId:string; reconstructionId:string;
  status:string; coordinateContractId:string; analysed:number; selected:SourceFace[]; errors:string[]; evaluations?:SourceEvaluation[]; }
interface SourceEvaluation {frameKey:string;faces:number;reason:string;face?:PortraitNativeFace;}

/** Inverse of the explicit rotate-then-resize analysis copy. Pixel-edge
 * coordinates match CoreVision rectangles; all four box corners are retained. */
export function detectorToRaw(point:PortraitFacePoint,w:number,h:number,rotation:number,dw:number,dh:number):PortraitFacePoint {
  const quarter=rotation===90||rotation===270;
  const x=point.x*(quarter?h:w)/dw,y=point.y*(quarter?w:h)/dh;
  if(rotation===90)return {x:y,y:h-x};
  if(rotation===180)return {x:w-x,y:h-y};
  if(rotation===270)return {x:w-y,y:x};
  return {x,y};
}
function atomicText(path:string,text:string):void {
  const file=fs.openSync(path+'.tmp',fs.OpenMode.CREATE|fs.OpenMode.READ_WRITE|fs.OpenMode.TRUNC);
  try{fs.writeSync(file.fd,text);}finally{fs.closeSync(file);}
  fs.renameSync(path+'.tmp',path);
}

/** Runs only after the original owner has destroyed its reconstruction session.
 * Produces references/rays, never invents a head centre or a PLY basis. */
export async function preparePortraitSources(context:common.UIAbilityContext,jobId:string,isIdle:()=>boolean,mayRelease:()=>boolean):Promise<void> {
  if(!/^[a-f0-9]{32}$/.test(jobId)||!isIdle())return;
  const model=context.filesDir+'/models/'+jobId;
  const inputPath=model+'/portrait.input.json';
  if(!fs.accessSync(inputPath))return;
  const input=JSON.parse(fs.readTextSync(inputPath)) as PortraitInput;
  if(input.reconstructionId!==jobId||!/^[a-f0-9]{32}$/.test(input.captureId)||!/^[a-f0-9]{64}$/.test(input.assetHash))return;
  const output=model+'/portrait.sources.json';
  let previous:SourceReport|undefined=undefined;
  if(fs.accessSync(output)){try{previous=JSON.parse(fs.readTextSync(output)) as SourceReport;}catch(_){}}
  const vision=new HuaweiPortraitVisionService(isIdle,mayRelease);
  const report:SourceReport={schemaVersion:1,inputVersion:'capture-reference-v1',assetHash:input.assetHash,
    captureId:input.captureId,reconstructionId:jobId,status:'NOT_ANALYSED',coordinateContractId:'unverified',analysed:0,selected:[],errors:[],evaluations:[]};
  try{
    await native.arCamera('{"op":"portraitEvidenceFlush"}');
    if(!isIdle())return;
    const index=JSON.parse((await native.arCamera(JSON.stringify({op:'portraitCandidateIndex',root:context.filesDir,
      captureId:input.captureId,jobId,assetHash:input.assetHash}))).json) as CandidateIndex;
    if(previous?.assetHash===input.assetHash&&previous.inputVersion===index.inputVersion){
      // Keep the completed report on a cache hit; finally must not overwrite it.
      report.status=previous.status;report.inputVersion=previous.inputVersion;report.selected=previous.selected;
      report.analysed=previous.analysed;report.errors=previous.errors;report.evaluations=previous.evaluations;return;
    }
    report.inputVersion=index.inputVersion;
    const evidenceDir=context.filesDir+'/portrait-evidence/'+input.captureId;
    if(fs.accessSync(evidenceDir))atomicText(evidenceDir+'/capture-reference-'+jobId+'.json',JSON.stringify(index));
    report.status=index.status;
    if(index.status!=='EXACT_INTERSECTION_READY'||!isIdle())return;
    if(!await vision.begin()){report.status='VISION_NOT_AVAILABLE';return;}
    const observations:SourceFace[]=[];
    for(const candidate of index.candidates.slice(0,8)){
      if(!isIdle()){report.status='CAPTURE_PREEMPTED';break;}
      const source=candidate.source.imageRef,rotation=candidate.source.rawToGuideRotationCW;
      if(!/^frames\/f[0-9]+\.nv21$/.test(source.file)||source.format!=='nv21'||source.bytes!==source.w*source.h*3/2||
        (rotation!==0&&rotation!==90&&rotation!==180&&rotation!==270)){report.errors.push('IMAGE_LAYOUT_UNKNOWN');continue;}
      let pixel:image.PixelMap|undefined=undefined;
      try{
        const file=await fs.open(context.filesDir+'/capture-packages/'+input.captureId+'/'+source.file,fs.OpenMode.READ_ONLY);
        const bytes=new ArrayBuffer(source.bytes);
        try{if(await fs.read(file.fd,bytes)!==bytes.byteLength)throw new Error('SOURCE_READ_INCOMPLETE');}finally{await fs.close(file);}
        if(!isIdle()){report.status='CAPTURE_PREEMPTED';break;}
        pixel=await image.createPixelMap(bytes,{size:{width:source.w,height:source.h},srcPixelFormat:image.PixelMapFormat.NV21,
          pixelFormat:image.PixelMapFormat.RGBA_8888,editable:true});
        if(rotation)await pixel.rotate(rotation);
        const scale=Math.min(1,1280/Math.max(source.w,source.h));if(scale<1)await pixel.scale(scale,scale);
        const size=(await pixel.getImageInfo()).size;
        const faces=await vision.detect(pixel);report.analysed++;
        if(faces===null){report.status='BUDGET_OR_CAPTURE_PREEMPTED';break;}
        // No automatic identity swapping between multiple faces.
        const evaluation:SourceEvaluation={frameKey:candidate.source.frameKey,faces:faces.length,reason:'FACE_COUNT'};
        report.evaluations?.push(evaluation);
        if(faces.length!==1)continue;
        const face=faces[0];
        evaluation.face=face;evaluation.reason='SOURCE_QUALITY';
        if(face.yaw===null||face.pitch===null||face.roll===null||face.probability<.9||face.width<160||
          Math.abs(face.yaw)>15||Math.abs(face.pitch)>25||Math.abs(face.roll)>25||face.points.length!==5||
          (face.block!==null&&face.block!==-1&&face.block!==0))continue;
        // Wider source pitch/roll only admits a navigation reference. The
        // horizontal final render still must pass the original strict gate.
        evaluation.reason='NAVIGATION_REFERENCE_REQUIRES_FINAL_VERIFICATION';
        const corners:PortraitFacePoint[]=[{x:face.left,y:face.top},{x:face.left+face.width,y:face.top},
          {x:face.left+face.width,y:face.top+face.height},{x:face.left,y:face.top+face.height}];
        observations.push({candidate,face,detectorWidth:size.width,detectorHeight:size.height,
          rawPoints:face.points.map((p:PortraitFacePoint):PortraitFacePoint=>detectorToRaw(p,source.w,source.h,rotation,size.width,size.height)),
          rawBoxCorners:corners.map((p:PortraitFacePoint):PortraitFacePoint=>detectorToRaw(p,source.w,source.h,rotation,size.width,size.height)),
          rawToDetector:[source.w,source.h,rotation,size.width,size.height,0,0]});
      }catch(error){report.errors.push(String(error));}
      finally{if(pixel)await pixel.release();}
    }
    observations.sort((a:SourceFace,b:SourceFace):number=>Math.abs(a.face.yaw??180)-Math.abs(b.face.yaw??180)||b.face.probability-a.face.probability);
    report.selected=observations.slice(0,3);
    // A real source match is still not proof of the final PLY coordinate basis.
    // Keep the existing bounded fallback until source->PLY validation exists.
    if(report.selected.length)report.status='SOURCE_REFERENCES_READY_PLY_CONTRACT_UNVERIFIED';
    else if(report.status==='EXACT_INTERSECTION_READY')report.status='NO_CONFIRMED_FRONT_REFERENCE';
  }catch(error){report.status='OPTIONAL_SOURCE_FAILED';report.errors.push(String(error));}
  finally{
    try{await vision.end();}catch(_){}
    try{atomicText(output,JSON.stringify(report));}catch(_){}
    console.info('SELF_PORTRAIT_SOURCE_PREPARATION '+JSON.stringify({jobId,status:report.status,analysed:report.analysed,selected:report.selected.length}));
  }
}
