import { common } from '@kit.AbilityKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import native from 'libself_native.so';
import { AssetStore } from './AssetStore';
import { ReconstructionCapability, ReconstructionClient, ReconstructionProgress } from './ReconstructionClient';

interface PlyHeader { vertexCount:number; strideBytes:number; xOffset:number; yOffset:number; zOffset:number; dataOffset:number; }
interface RobustBounds { center:number[]; radius:number; }
interface AxisRange { low:number; high:number; }
interface ReconstructionViewInit {
  schemaVersion:number; target:number[]; camera:number[]; up:number[];
  fovDegrees:number; targetFaceFraction:number; reconstructionMethod:string;
  viewerInit:string; pointCount:number; assetSha256:string; sourceSha256:string;
  qualityWarnings?:string[];
}

/** Device-local reconstruction task: one job, honest states, no PC transport. */
export interface LocalReconStatus { state:'capturing'|'building'|'paused'|'saved'|'failed'|'idle'; progress:number; frames:number; message:string; modelPath:string; }

export class LocalReconstructionService {
  private static sole:LocalReconstructionService|undefined=undefined;
  static shared():LocalReconstructionService{if(!LocalReconstructionService.sole)LocalReconstructionService.sole=new LocalReconstructionService();return LocalReconstructionService.sole;}
  private client:ReconstructionClient=new ReconstructionClient();
  private jobId:string='';
  private jobClip:string='';
  private lastError:string='';
  async probe():Promise<ReconstructionCapability>{return this.client.probe();}
  currentJobId():string{return this.jobId;}
  /** Binds the just-finished recording file to the live capture job's frame stream. */
  markClip(name:string):void{this.jobClip=name;}
  currentClip():string{return this.jobClip;}
  /** Idempotent per capture: closes any stale job, then creates the on-device session. */
  async beginCapture(context:common.UIAbilityContext):Promise<string>{
    if(this.jobId){await this.quietClose();}
    const jobId=util.generateRandomUUID(false).replace(/-/g,'');
    // The previous build command can still be settling in the native gate; one
    // short retry absorbs the transient so the shutter is never blocked long.
    try{await this.client.create(context.filesDir,jobId,256*1024*1024);}
    catch(error){
      if(!String(error).includes('in flight'))throw new Error(String(error));
      await new Promise<void>((resolve)=>setTimeout(resolve,2000));
      await this.client.create(context.filesDir,jobId,256*1024*1024);
    }
    this.jobId=jobId;this.lastError='';
    console.info('SELF_LOCAL_RECON_CREATED '+jobId);
    return jobId;
  }
  /** Called after the user ends the capture: verified StartSession(writeInfo) builds and writes the PLY. */
  async build():Promise<ReconstructionProgress>{
    if(!this.jobId)throw new Error('没有进行中的端侧采集任务');
    // Verified probe order: release the AR camera stack before the heavy build.
    // Idempotent - the capture page's own dispose calls close again harmlessly.
    try{await native.arCamera('{"op":"close"}');}catch(_){}
    return this.client.start();
  }
  async status():Promise<LocalReconStatus>{
    if(!this.jobId)return {state:'idle',progress:0,frames:0,message:'',modelPath:''};
    const progress=await this.client.status();
    const state=progress.state;
    if(progress.error)this.lastError=progress.error;
    if(state==='capturing')return {state:'capturing',progress:0,frames:progress.frames,message:'',modelPath:''};
    if(state==='building'||state==='paused')return {state:state==='paused'?'paused':'building',progress:Math.max(0,Math.min(1,progress.progress)),frames:progress.frames,message:'',modelPath:''};
    if(state==='saved-unverified')return {state:'saved',progress:1,frames:progress.frames,message:'',modelPath:progress.modelPath};
    if(state==='failed')return {state:'failed',progress:0,frames:progress.frames,message:progress.error||this.lastError,modelPath:''};
    return {state:'idle',progress:0,frames:progress.frames,message:progress.error||'',modelPath:''};
  }
  async cancel():Promise<void>{await this.quietClose();}
  private async quietClose():Promise<void>{
    const id=this.jobId;this.jobId='';
    if(!id)return;
    try{await this.client.close();}
    catch(_){this.client=new ReconstructionClient();}
    console.info('SELF_LOCAL_RECON_CLOSED '+id);
  }
  /** mkdir -p equivalent: single-level mkdirSync cannot create parents. */
  private ensureDir(path:string):void{
    if(fs.accessSync(path))return;
    const parent=path.substring(0,path.lastIndexOf('/'));
    if(parent&&parent.length>1)this.ensureDir(parent);
    try{fs.mkdirSync(path);}catch(_){}
  }
  /**
   * Finalizer replacing the PC download step. Policy (device-verified 2026-10-04):
   * a completed SDK model is ALWAYS accepted - validation records quality flags and
   * only falls back to a safe viewer init; it never rejects the capture.
   */
  async finalize(context:common.UIAbilityContext,assets:AssetStore,jobId:string):Promise<void>{
    const workDir=context.filesDir+'/self-reconstruction/'+jobId;
    const source=workDir+'/original.ply';
    if(!fs.accessSync(source))throw new Error('重建没有产生模型文件');
    const bytes=this.readAll(source);
    const warnings:string[]=[];
    if(bytes.byteLength<4096)warnings.push('tiny-file');
    let header:PlyHeader|undefined;
    try{header=this.parsePlyHeader(bytes);}
    catch(error){console.warn('SELF_LOCAL_RECON_HEADER_SOFTFAIL '+String(error));}
    let bounds:RobustBounds|undefined;
    if(header){
      if(header.vertexCount<500)warnings.push('low-vertex-count');
      try{bounds=this.robustBounds(bytes,header);}
      catch(error){console.warn('SELF_LOCAL_RECON_BOUNDS_SOFTFAIL '+String(error));}
    }else warnings.push('header-unparsed');
    const sha=this.sha256(bytes);
    const directory=context.filesDir+'/models/'+jobId;
    this.ensureDir(directory);
    // Original bytes are preserved verbatim; only the copy is committed atomically.
    assets.writeAtomic(directory+'/portrait.gaussian.ply',bytes.buffer as ArrayBuffer);
    const view=this.viewJson(header,bounds,sha,warnings);
    assets.writeAtomic(directory+'/portrait.view.json',JSON.stringify(view));
    console.info('SELF_LOCAL_RECON_FINALIZED '+JSON.stringify({jobId,
      points:header?header.vertexCount:0,bytes:bytes.byteLength,sha256:sha.substring(0,16),
      warnings,bounds:bounds?bounds.center.concat([bounds.radius]):[]}));
  }
  private readAll(path:string):Uint8Array{
    const file=fs.openSync(path,fs.OpenMode.READ_ONLY);
    try{
      const length=fs.statSync(file.fd).size;
      if(length<=0||length>192*1024*1024)throw new Error('模型文件大小异常');
      const bytes=new ArrayBuffer(length);let offset=0;
      while(offset<length){
        const part=new ArrayBuffer(Math.min(1<<20,length-offset));
        const read=fs.readSync(file.fd,part,{offset});
        if(read<=0)throw new Error('模型文件读取不完整');
        new Uint8Array(bytes).set(new Uint8Array(part,0,read),offset);offset+=read;
      }
      return new Uint8Array(bytes);
    }finally{fs.closeSync(file);}
  }
  /** Byte offset just past the "end_header\n" marker; -1 when absent. */
  private static endHeaderOffset(bytes:Uint8Array):number{
    const limit=Math.min(bytes.length,16384);
    for(let i=0;i+10<limit;i++){
      if(bytes[i]===101&&bytes[i+1]===110&&bytes[i+2]===100&&bytes[i+3]===95&&bytes[i+4]===104&&bytes[i+5]===101&&bytes[i+6]===97&&bytes[i+7]===100&&bytes[i+8]===101&&bytes[i+9]===114){
        return bytes[i+10]===10?i+11:i+10;
      }
    }
    return -1;
  }
  private parsePlyHeader(bytes:Uint8Array):PlyHeader{
    const end=LocalReconstructionService.endHeaderOffset(bytes);
    if(end<0)throw new Error('不是有效的 PLY 文件');
    let text='';
    for(let i=0;i<end;i++)text+=String.fromCharCode(bytes[i]);
    if(!text.startsWith('ply'))throw new Error('PLY 头无效');
    if(!/format binary_little_endian/.test(text))throw new Error('仅支持二进制 PLY');
    const match=text.match(/element vertex (\d+)/);
    if(!match)throw new Error('PLY 缺少顶点数');
    const vertexCount=parseInt(match[1],10);
    const lines=text.split('\n');
    let stride=0,xOffset=-1,yOffset=-1,zOffset=-1;
    for(const line of lines){
      const parts=line.trim().split(/\s+/);
      if(parts[0]==='property'){
        const size=parts[1]==='float'||parts[1]==='int'||parts[1]==='uint'?4:parts[1]==='double'?8:parts[1]==='short'||parts[1]==='ushort'?2:parts[1]==='char'||parts[1]==='uchar'?1:0;
        if(size<=0)throw new Error('PLY 含未知属性类型 '+parts[1]);
        if(parts[2]==='x')xOffset=stride;
        if(parts[2]==='y')yOffset=stride;
        if(parts[2]==='z')zOffset=stride;
        stride+=size;
      }else if(parts[0]==='element'&&parts[1]!=='vertex')break;
    }
    if(xOffset<0||yOffset<0||zOffset<0||stride<=0)throw new Error('PLY 缺少 x/y/z 属性');
    return {vertexCount,strideBytes:stride,xOffset,yOffset,zOffset,dataOffset:end};
  }
  /** Robust P2/P98 bounds for viewer init only; never used to filter or crop points. */
  private robustBounds(bytes:Uint8Array,header:PlyHeader):RobustBounds{
    const dataStart=header.dataOffset;
    const samples=Math.min(header.vertexCount,4096);
    const step=Math.max(1,Math.floor(header.vertexCount/samples));
    const xs:number[]=[],ys:number[]=[],zs:number[]=[];
    const view=new DataView(bytes.buffer as ArrayBuffer,bytes.byteOffset,bytes.byteLength);
    for(let i=0;i<header.vertexCount&&xs.length<samples;i+=step){
      const base=dataStart+i*header.strideBytes;
      if(base+header.strideBytes>bytes.byteLength)break;
      xs.push(view.getFloat32(base+header.xOffset,true));
      ys.push(view.getFloat32(base+header.yOffset,true));
      zs.push(view.getFloat32(base+header.zOffset,true));
    }
    const axis=(values:number[]):AxisRange=>{
      const finite=values.filter((value:number)=>Number.isFinite(value)).sort((a:number,b:number)=>a-b);
      if(finite.length<16)throw new Error('重建坐标无效');
      const low=finite[Math.floor(finite.length*0.02)],high=finite[Math.floor(finite.length*0.98)];
      const range:AxisRange={low:low??finite[0],high:high??finite[finite.length-1]};
      return range;
    };
    const x=axis(xs),y=axis(ys),z=axis(zs);
    const center=[(x.low+x.high)/2,(y.low+y.high)/2,(z.low+z.high)/2];
    // Robust HALF-DIAGONAL of the P2/P98 box x1.1. The previous max-sample radius
    // let AR world-drift outliers push the camera ~173x too far (device-verified
    // against the reference PLY: 1.16 robust vs 200.6 outlier radius).
    const half=Math.hypot((x.high-x.low)/2,(y.high-y.low)/2,(z.high-z.low)/2);
    const radius=half*1.1;
    if(!Number.isFinite(radius)||radius<=0)throw new Error('重建包围盒无效');
    const bounds:RobustBounds={center,radius};
    return bounds;
  }
  private viewJson(header:PlyHeader|undefined,bounds:RobustBounds|undefined,sha:string,warnings:string[]):ReconstructionViewInit{
    // Honest viewer init: robust bounds when parseable, otherwise a neutral unit
    // fallback. Never presented as a source camera; quality flags stay visible.
    const center=bounds?bounds.center:[0,0,0];
    const radius=bounds?bounds.radius:1;
    const distance=radius*2.4;
    const view:ReconstructionViewInit={
      schemaVersion:1,
      target:center,
      camera:[center[0],center[1],center[2]+distance],
      up:[0,1,0],
      fovDegrees:60,
      targetFaceFraction:0.5,
      reconstructionMethod:'device-huawei-spatial-recon-v1',
      viewerInit:bounds?'robust-bounds':'fallback-unit',
      pointCount:header?header.vertexCount:0,
      assetSha256:sha,
      sourceSha256:sha};
    if(warnings.length>0)view.qualityWarnings=warnings;
    return view;
  }
  private sha256(bytes:Uint8Array):string{
    const md=cryptoFramework.createMd('SHA256');
    md.updateSync({data:bytes});
    const digest=md.digestSync().data;
    let value='';
    for(let i=0;i<digest.length;i++)value+=digest[i].toString(16).padStart(2,'0');
    return value;
  }
}
