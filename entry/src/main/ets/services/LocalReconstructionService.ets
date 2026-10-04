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
interface ArchiveBeginResult { ok:boolean; message?:string; }
interface ArchiveEndResult { ok:boolean; state:string; captureId:string; candidates:number; written:number; dropped:number; error:string; }

/** Device-local reconstruction: package-first capture, serialized native tasks, honest states. */
export interface LocalReconStatus { state:'capturing'|'building'|'paused'|'saved'|'failed'|'idle'; progress:number; frames:number; message:string; modelPath:string; }

export class LocalReconstructionService {
  private static sole:LocalReconstructionService|undefined=undefined;
  static shared():LocalReconstructionService{if(!LocalReconstructionService.sole)LocalReconstructionService.sole=new LocalReconstructionService();return LocalReconstructionService.sole;}
  private client:ReconstructionClient=new ReconstructionClient();
  // Single coordinator: heavy rebuild sequences run through one promise chain so a
  // busy verification build can never be raced by our own next command.
  private chain:Promise<void>=Promise.resolve();
  private jobId:string='';
  private jobClip:string='';
  private captureId:string='';
  private liveJobId:string='';
  private packageDir:string='';
  private packageState:string='';
  private packageFrames:number=0;
  private lastError:string='';
  private freshClient():ReconstructionClient{this.client=new ReconstructionClient();return this.client;}
  private run<T>(task:()=>Promise<T>):Promise<T>{
    const attempt=this.chain.then(task,task);
    this.chain=attempt.then(()=>{},()=>{});
    return attempt;
  }
  async probe():Promise<ReconstructionCapability>{return this.client.probe();}
  currentJobId():string{return this.jobId;}
  /** Binds the just-finished recording file to the capture package that can rebuild it. */
  markClip(name:string):void{this.jobClip=name;}
  currentClip():string{return this.jobClip;}
  packageInfo():string{return JSON.stringify({captureId:this.captureId,state:this.packageState,frames:this.packageFrames,live:this.liveJobId!==''});}
  /**
   * Capture start. The synchronized package ALWAYS starts first: replayability
   * never depends on winning a reconstruction session. The live PushARFrame
   * session is the current default build path (verified); if its creation loses a
   * fair race with a still-running verification build, the recording continues
   * and the package-based replay covers the rebuild. Nothing is swallowed.
   */
  async beginCapture(context:common.UIAbilityContext):Promise<string>{
    if(this.jobId){await this.quietClose();}
    this.captureId=util.generateRandomUUID(false).replace(/-/g,'');
    this.liveJobId='';
    this.packageDir=context.filesDir+'/capture-packages/'+this.captureId;
    this.packageState='CAPTURING';this.packageFrames=0;this.lastError='';this.jobClip='';
    const begin=JSON.parse((await native.arCamera(JSON.stringify({op:'archiveBegin',dir:this.packageDir,captureId:this.captureId}))).json) as ArchiveBeginResult;
    if(!begin.ok)throw new Error(begin.message??'采集包启动失败');
    console.info('SELF_ARCHIVE_BEGIN '+this.captureId);
    try{
      await this.freshClient().create(context.filesDir,this.captureId,256*1024*1024);
      this.liveJobId=this.captureId;
      console.info('SELF_RECON_LIVE_CREATED '+this.liveJobId);
    }catch(error){
      // Honest degradation: this capture rebuilds from its sealed package.
      this.liveJobId='';
      console.warn('SELF_RECON_LIVE_CREATE_DEFERRED_TO_PACKAGE '+String(error));
    }
    return this.captureId;
  }
  /** Capture stop: seal the package with the recording's hash, then bind the clip. */
  async finishCapture(clipName:string,videoPath:string,durationMs:number):Promise<ArchiveEndResult>{
    const sha=await this.sha256File(videoPath);
    const end=JSON.parse((await native.arCamera(JSON.stringify({op:'archiveEnd',videoSha256:sha,videoFile:clipName,durationMs}))).json) as ArchiveEndResult;
    this.packageState=end.state;this.packageFrames=end.written;
    this.markClip(clipName);
    console.info('SELF_ARCHIVE_SEALED '+JSON.stringify(end));
    return end;
  }
  /**
   * User-facing build. Preferred: the live PushARFrame control session (verified
   * path, A). Fallback when no live session exists: offline PushFrame replay of
   * the sealed package (B) - this also survives app exit and device restart.
   */
  async build(context:common.UIAbilityContext):Promise<string>{
    if(this.liveJobId){
      const id=this.liveJobId;this.liveJobId='';this.jobId=id;this.lastError='';
      try{await native.arCamera('{"op":"close"}');}catch(_){}
      await this.client.start();
      console.info('SELF_RECON_LIVE_STARTED '+id);
      return id;
    }
    if(this.packageState!=='SEALED'&&this.packageState!=='PARTIAL')
      throw new Error(this.packageState===''?'这段拍摄没有同步采集包，无法重建；请再拍一段新的。':'采集包尚未封存（'+this.packageState+'）');
    if(this.packageFrames<2)throw new Error('采集包有效帧不足（'+this.packageFrames+'），请重新拍摄');
    const replayJobId=util.generateRandomUUID(false).replace(/-/g,'');
    this.jobId=replayJobId;this.lastError='';
    try{await native.arCamera('{"op":"close"}');}catch(_){}
    await this.run(async():Promise<ReconstructionProgress>=>{
      return await this.freshClient().replay(context.filesDir,replayJobId,256*1024*1024,this.packageDir,false);
    });
    console.info('SELF_RECON_REPLAY_STARTED '+replayJobId+' pkg='+this.captureId+' frames='+this.packageFrames);
    return replayJobId;
  }
  /**
   * Verification leg B (task order: A completes and releases first): after the
   * live model is done, rebuild the SAME sealed package from a brand-new session
   * via PushFrame. Logged for the A/B comparison; produces its own PLY under
   * self-reconstruction/{replayId} without touching the user's star.
   */
  runVerificationReplay(context:common.UIAbilityContext):void{
    const pkgState=this.packageState;
    const pkgDir=this.packageDir;
    const pkgFrames=this.packageFrames;
    const captureId=this.captureId;
    if(pkgState!=='SEALED'&&pkgState!=='PARTIAL'){console.warn('SELF_REPLAY_VERIFY_SKIP state='+pkgState);return;}
    const task=async():Promise<void>=>{
      // The finalize just ran while the 5s poll timer may still hold the native
      // gate for a moment; wait it out instead of racing (device log 22:26:59).
      await new Promise<void>((resolve)=>setTimeout(resolve,1200));
      try{await this.client.close();}
      catch(error){
        if(!String(error).includes('in flight')){this.freshClient();}
        await new Promise<void>((resolve)=>setTimeout(resolve,1500));
        try{await this.client.close();}catch(_){this.freshClient();}
      }
      const replayId=util.generateRandomUUID(false).replace(/-/g,'');
      const client=this.freshClient();
      let fed=false;
      try{
        await client.replay(context.filesDir,replayId,256*1024*1024,pkgDir,false);
        fed=true;
      }catch(error){
        // Retry once with package-consistent time rebasing if the SDK rejects
        // wall-clock-old absolute timestamps (contract verified on device only).
        console.warn('SELF_REPLAY_VERIFY_FEED_RETRY '+String(error));
        const retryId=util.generateRandomUUID(false).replace(/-/g,'');
        const retryClient=this.freshClient();
        await retryClient.replay(context.filesDir,retryId,256*1024*1024,pkgDir,true);
        return await this.watchVerification(retryClient,retryId,captureId,pkgFrames);
      }
      if(fed)await this.watchVerification(client,replayId,captureId,pkgFrames);
    };
    const p=this.run<void>(task);
    p.then(()=>{},(error:Error)=>{console.warn('SELF_REPLAY_VERIFY_FAILED '+String(error));});
  }
  private async watchVerification(client:ReconstructionClient,replayId:string,captureId:string,frames:number):Promise<void>{
    console.info('SELF_REPLAY_VERIFY_FEEDING '+replayId+' pkg='+captureId+' frames='+frames);
    for(let i=0;i<240;i++){
      await new Promise<void>((resolve)=>setTimeout(resolve,3000));
      let status:ReconstructionProgress;
      try{status=await client.request({op:'status',jobId:replayId});}
      catch(error){ if(String(error).includes('in flight'))continue; throw error instanceof Error?error:new Error(String(error)); }
      if(status.state==='saved-unverified'||status.state==='failed'){
        console.info('SELF_REPLAY_VERIFY_DONE '+replayId+' '+status.state+' frames='+status.frames+' model='+status.modelPath+' error='+status.error);
        try{await client.close();}catch(_){}
        return;
      }
    }
    console.warn('SELF_REPLAY_VERIFY_TIMEOUT '+replayId);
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
    const id=this.jobId;this.jobId='';this.liveJobId='';
    if(!id)return;
    try{await this.client.close();}
    catch(_){this.client=new ReconstructionClient();}
    console.info('SELF_LOCAL_RECON_CLOSED '+id);
  }
  private async sha256File(path:string):Promise<string>{
    const md=cryptoFramework.createMd('SHA256');
    const file=fs.openSync(path,fs.OpenMode.READ_ONLY);
    try{
      let offset=0;const size=fs.statSync(file.fd).size;
      while(offset<size){
        const part=new ArrayBuffer(Math.min(1<<20,size-offset));
        const read=fs.readSync(file.fd,part,{offset});
        if(read<=0)break;
        await md.update({data:new Uint8Array(part,0,read)});
        offset+=read;
      }
    }finally{fs.closeSync(file);}
    const digest=md.digestSync().data;
    let value='';
    for(let i=0;i<digest.length;i++)value+=digest[i].toString(16).padStart(2,'0');
    return value;
  }
  /**
   * Finalizer: a completed SDK model is ALWAYS accepted - validation records
   * quality flags and falls back to a safe viewer init; it never rejects.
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
    assets.writeAtomic(directory+'/portrait.gaussian.ply',bytes.buffer as ArrayBuffer);
    const view=this.viewJson(header,bounds,sha,warnings);
    assets.writeAtomic(directory+'/portrait.view.json',JSON.stringify(view));
    console.info('SELF_LOCAL_RECON_FINALIZED '+JSON.stringify({jobId,
      points:header?header.vertexCount:0,bytes:bytes.byteLength,sha256:sha.substring(0,16),
      warnings,bounds:bounds?bounds.center.concat([bounds.radius]):[]}));
  }
  /** mkdir -p equivalent: single-level mkdirSync cannot create parents. */
  private ensureDir(path:string):void{
    if(fs.accessSync(path))return;
    const parent=path.substring(0,path.lastIndexOf('/'));
    if(parent&&parent.length>1)this.ensureDir(parent);
    try{fs.mkdirSync(path);}catch(_){}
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
    // Median center: robust to ANY outlier fraction below 50%. P2/P98 boxes were
    // still ~400 units wide on device PLYs where drift splats exceed 2% of points
    // (device log 2026-10-04: radius stayed 219 -> the viewer showed a ball).
    const median=(values:number[]):number=>{
      const finite=values.filter((value:number)=>Number.isFinite(value)).sort((a:number,b:number)=>a-b);
      if(finite.length<16)throw new Error('重建坐标无效');
      return finite[Math.floor(finite.length/2)];
    };
    const center=[median(xs),median(ys),median(zs)];
    const distances:number[]=[];
    for(let i=0;i<xs.length;i++){
      const d=Math.hypot(xs[i]-center[0],ys[i]-center[1],zs[i]-center[2]);
      if(Number.isFinite(d))distances.push(d);
    }
    distances.sort((a:number,b:number)=>a-b);
    if(distances.length<16)throw new Error('重建坐标无效');
    // P90 distance from the median center: the dense subject core, insensitive to
    // even heavy drift tails; the PLY itself is never cropped (view init only).
    const radius=Math.max(0.05,distances[Math.floor(distances.length*0.9)]*1.15);
    if(!Number.isFinite(radius)||radius<=0)throw new Error('重建包围盒无效');
    const bounds:RobustBounds={center,radius};
    return bounds;
  }
  private viewJson(header:PlyHeader|undefined,bounds:RobustBounds|undefined,sha:string,warnings:string[]):ReconstructionViewInit{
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
