import { common } from '@kit.AbilityKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { image } from '@kit.ImageKit';
import { HuaweiPortraitVisionService, PortraitNativeFace } from './HuaweiPortraitVisionService';
import { LocalReconstructionService } from './LocalReconstructionService';
interface SourceImage { file:string; format:string; w:number; h:number; bytes:number; }
interface SourceRecord { frameId:string; image:SourceImage; }
interface DiagnosticFrame {frameId:string;width:number;height:number;faces:PortraitNativeFace[]|null;error:string;}
interface DiagnosticReport {schemaVersion:number;api:string;initialized:boolean;captureId:string;orientationContract:string;frames:DiagnosticFrame[];error:string;}
/** Explicit R1 engineering invocation. Writes diagnostics separately; never
 * changes a model, profile, camera, archive, or reconstruction outcome. */
export async function runPortraitSourceDiagnostic(context:common.UIAbilityContext,captureId:string):Promise<void>{
  if(!/^[a-f0-9]{32}$/.test(captureId))throw new Error('Invalid capture identity');
  const service=new HuaweiPortraitVisionService(()=>LocalReconstructionService.shared().isPortraitAnalysisIdle());
  const report:DiagnosticReport={schemaVersion:1,api:'CoreVisionKit.faceDetector',initialized:false,
    captureId,orientationContract:'raw archive; analysis orientation unverified',frames:[],error:''};
  try{
    const dir=context.filesDir+'/capture-packages/'+captureId;
    const records=fs.readTextSync(dir+'/frame-index.jsonl').trim().split('\n');
    report.initialized=await service.begin();
    if(!report.initialized)throw new Error('VISION_UNSUPPORTED_OR_NOT_IDLE');
    for(let i=0;i<6&&i<records.length;i++){
      const record=JSON.parse(records[Math.floor(i*(records.length-1)/Math.max(1,Math.min(6,records.length)-1))]) as SourceRecord;
      const source=record.image;
      const item:DiagnosticFrame={frameId:record.frameId,width:source.w,height:source.h,faces:null,error:''};
      report.frames.push(item);
      let pixel:image.PixelMap|undefined=undefined;
      try{
        if(!/^frames\/f[0-9]+\.nv21$/.test(source.file)||source.format!=='nv21'||source.bytes!==source.w*source.h*3/2)throw new Error('SOURCE_LAYOUT_UNKNOWN');
        const file=fs.openSync(dir+'/'+source.file,fs.OpenMode.READ_ONLY);
        const bytes=new ArrayBuffer(source.bytes);
        try{if(fs.statSync(file.fd).size!==bytes.byteLength||fs.readSync(file.fd,bytes)!==bytes.byteLength)throw new Error('SOURCE_BYTES_INVALID');}finally{fs.closeSync(file);}
        pixel=await image.createPixelMap(bytes,{size:{width:source.w,height:source.h},srcPixelFormat:image.PixelMapFormat.NV21,pixelFormat:image.PixelMapFormat.RGBA_8888,editable:true});
        const scale=Math.min(1,1280/Math.max(source.w,source.h));
        if(scale<1)await pixel.scale(scale,scale);
        const info=await pixel.getImageInfo();item.width=info.size.width;item.height=info.size.height;
        item.faces=await service.detect(pixel);
        if(item.faces===null){item.error='BUDGET_OR_CANCELLED';break;}
      }catch(error){item.error=String(error);}
      finally{if(pixel)await pixel.release();}
    }
  }catch(error){report.error=String(error);}
  finally{await service.end();}
  const path=context.filesDir+'/portrait-source-r1-'+captureId+'.json';
  const file=fs.openSync(path+'.tmp',fs.OpenMode.CREATE|fs.OpenMode.READ_WRITE|fs.OpenMode.TRUNC);
  try{fs.writeSync(file.fd,JSON.stringify(report));fs.fsyncSync(file.fd);}finally{fs.closeSync(file);}
  fs.renameSync(path+'.tmp',path);
  console.info('SELF_PORTRAIT_R1 '+JSON.stringify({initialized:report.initialized,frames:report.frames.length,
    faces:report.frames.map((frame:DiagnosticFrame)=>frame.faces?.length??-1),error:report.error}));
}
