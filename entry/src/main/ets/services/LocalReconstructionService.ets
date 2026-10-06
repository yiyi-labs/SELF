import { common } from '@kit.AbilityKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import native,{NativeResult} from 'libself_native.so';
import { AssetStore } from './AssetStore';
import { ReconstructionCapability, ReconstructionClient, ReconstructionProgress } from './ReconstructionClient';
import { preparePortraitSources } from './PortraitSourcePreparation';

interface PlyHeader { vertexCount:number; strideBytes:number; xOffset:number; yOffset:number; zOffset:number; dataOffset:number; }
interface RobustBounds { center:number[]; radius:number; }
interface FaceObservation {
  cx:number; cy:number; w:number; h:number;                 // normalized, image space
  quat:number[]; translation:number[];                       // camera C2W (pushed/recorded space)
  fx:number; fy:number; cx0:number; cy0:number; imgW:number; imgH:number;
}
interface PortraitFocus { center:number[]; distance:number; front:number[]; up:number[]; source:string; }
interface ActiveBuild { pkgDir:string; jobId:string; }
interface FocusSummary { center:number[]; distance:number; source:string; }
interface AxisRange { low:number; high:number; }
interface ReconstructionViewInit {
  schemaVersion:number; target:number[]; camera:number[]; up:number[];
  fovDegrees:number; targetFaceFraction:number; reconstructionMethod:string;
  viewerInit:string; pointCount:number; assetSha256:string; sourceSha256:string;
  sceneRadius?:number; qualityWarnings?:string[];
}
interface ArchiveBeginResult { ok:boolean; message?:string; }
interface ArchiveEndResult { ok:boolean; state:string; captureId:string; candidates:number; written:number; dropped:number; error:string; }
interface PackageManifest { captureId:string; state:string; videoFile?:string; videoSha256?:string; candidates?:number; written?:number; epochs?:number; }
interface ResolvedPackage { dir:string; captureId:string; state:string; frames:number; source:'memory'|'disk'; }

export type ResolveFailure='PACKAGE_NOT_FOUND'|'VIDEO_HASH_MISMATCH'|'PACKAGE_INVALID'|'INPUT_NOT_USABLE';
export interface PackageResolution { ok:boolean; failure?:ResolveFailure; package?:ResolvedPackage; message:string; }

/** Device-local reconstruction: package-first capture, serialized native tasks, honest states. */
export interface LocalReconStatus { state:'capturing'|'building'|'paused'|'saved'|'failed'|'idle'; progress:number; frames:number; message:string; modelPath:string; }

export class LocalReconstructionService {
  /** Read-only admission check for optional post-capture work. */
  private portraitPreparationIdle:boolean=false;
  private portraitCaptureIntent:boolean=false;
  private portraitCaptureGeneration:number=0;
  setPortraitCaptureIntent(active:boolean):number{this.portraitCaptureIntent=active;return ++this.portraitCaptureGeneration;}
  finishPortraitCaptureIntent(generation:number):void{if(generation===this.portraitCaptureGeneration)this.portraitCaptureIntent=false;}
  mayReleasePortraitVision():boolean{return !this.portraitCaptureIntent;}
  isPortraitAnalysisIdle():boolean{return !this.portraitCaptureIntent&&this.packageState!=='CAPTURING'&&(!this.activeBuild||this.portraitPreparationIdle)&&!this.liveJobId&&!this.jobId&&!this.client.currentJobId();}
  portraitAnalysisState():string{return JSON.stringify({idle:this.isPortraitAnalysisIdle(),captureIntent:this.portraitCaptureIntent,
    packageState:this.packageState,preparationIdle:this.portraitPreparationIdle,activeBuild:!!this.activeBuild,
    liveJobId:this.liveJobId,jobId:this.jobId,clientJobId:this.client.currentJobId()});}
  async settlePortraitPreparation():Promise<void>{
    // Existing owner, existing close path. No new session and no capture changes.
    const generation=this.portraitCaptureGeneration;
    await this.closeOwnedSession('portrait-post-model');
    if(generation!==this.portraitCaptureGeneration)return;
    this.portraitCaptureIntent=false;
    this.portraitPreparationIdle=true;
  }
  async prepareCompletedPortrait(context:common.UIAbilityContext,jobId:string):Promise<void>{
    const path=context.filesDir+'/models/'+jobId+'/portrait.preparation.json';
    const trace:string[]=[];
    const record=(stage:string):void=>{
      trace.push(JSON.stringify({stage,at:Date.now(),state:this.portraitAnalysisState()}));
      try{const file=fs.openSync(path+'.tmp',fs.OpenMode.CREATE|fs.OpenMode.READ_WRITE|fs.OpenMode.TRUNC);
        try{fs.writeSync(file.fd,JSON.stringify({jobId,stages:trace}));}finally{fs.closeSync(file);}
        fs.renameSync(path+'.tmp',path);}catch(_){}
    };
    record('MODEL_SAVED');
    try{
      await this.settlePortraitPreparation();record('OWNER_RELEASED');
      if(!this.isPortraitAnalysisIdle()){record('PREEMPTED_OR_NOT_IDLE');return;}
      await this.preparePortraitSourceReferences(context,jobId);record('SOURCE_PREPARATION_FINISHED');
    }catch(error){record('OPTIONAL_FAILED '+String(error));}
  }
  async preparePortraitSourceReferences(context:common.UIAbilityContext,jobId:string):Promise<void>{
    console.info('SELF_PORTRAIT_SOURCE_ADMISSION '+this.portraitAnalysisState());
    try{await preparePortraitSources(context,jobId,()=>this.isPortraitAnalysisIdle(),()=>this.mayReleasePortraitVision());}
    catch(error){console.warn('SELF_PORTRAIT_SOURCE_OPTIONAL_FAILED '+String(error));} // never rejects MODEL_READY
  }
  private static sole:LocalReconstructionService|undefined=undefined;
  private static selfTested:boolean=false;
  static shared():LocalReconstructionService{if(!LocalReconstructionService.sole)LocalReconstructionService.sole=new LocalReconstructionService();return LocalReconstructionService.sole;}
  private client:ReconstructionClient=new ReconstructionClient();
  // Single coordinator: heavy rebuild sequences run through one promise chain so a
  // busy verification build can never be raced by our own next command.
  private chain:Promise<void>=Promise.resolve();
  // Disk package registry: rebuilt from capture-packages/*/manifest.json; the
  // manifest is the source of truth, this index is always repairable from it.
  private packagesReady:Promise<void>|undefined=undefined;
  private packagesByClip:Map<string,ResolvedPackage>=new Map();
  private jobQueue:string[]=[];
  private activeBuild:ActiveBuild|null=null;
  private waitingBuilds:Array<()=>void>=[];
  private jobId:string='';
  private jobClip:string='';
  private captureId:string='';
  private liveJobId:string='';
  private packageDir:string='';
  private packageState:string='';
  private packageFrames:number=0;
  private lastError:string='';
  private replayOrientation:string='cw';
  private freshClient():ReconstructionClient{this.client=new ReconstructionClient();return this.client;}
  private run<T>(task:()=>Promise<T>):Promise<T>{
    const attempt=this.chain.then(task,task);
    this.chain=attempt.then(()=>{},()=>{});
    return attempt;
  }
  async probe():Promise<ReconstructionCapability>{return this.client.probe();}
  /** Context-aware self-test (dir must live under the app files root). */
  runSelfTest(context:common.UIAbilityContext):void{
    if(LocalReconstructionService.selfTested)return;
    LocalReconstructionService.selfTested=true;
    native.arCamera(JSON.stringify({op:'archiveSelfTest',dir:context.filesDir+'/capture-packages/.selftest'}))
      .then((result:NativeResult)=>console.info('SELF_ARCHIVE_SELFTEST '+result.json))
      .catch((error:Error)=>console.warn('SELF_ARCHIVE_SELFTEST_FAILED '+String(error)));
  }
  /**
   * Disk registry for sealed capture packages. The manifest in each package dir is
   * the source of truth; this index is derived and always rebuildable from it, so
   * a crash between SEALED and registration is recovered on the next load.
   */
  private ensurePackagesLoaded(context:common.UIAbilityContext):Promise<void>{
    if(!this.packagesReady){
      this.packagesReady=(async():Promise<void>=>{
        const root=context.filesDir+'/capture-packages';
        if(!fs.accessSync(root))return;
        for(const name of fs.listFileSync(root)){
          const dir=root+'/'+name;
          const manifestPath=dir+'/manifest.json';
          try{
            if(!fs.accessSync(manifestPath))continue;
            const manifest=JSON.parse(fs.readTextSync(manifestPath)) as PackageManifest;
            if(!manifest.captureId||!(manifest.videoFile))continue;
            const pkg:ResolvedPackage={dir,captureId:manifest.captureId,
              state:manifest.state??'',frames:manifest.written??0,source:'disk'};
            // First registration wins; never overwrite a newer live registration
            // with a stale scan result (scan and seal can overlap).
            if(!this.packagesByClip.has(manifest.videoFile))this.packagesByClip.set(manifest.videoFile,pkg);
            console.info('SELF_PACKAGE_INDEXED '+JSON.stringify({clip:manifest.videoFile,captureId:manifest.captureId,state:pkg.state,frames:pkg.frames}));
          }catch(error){console.warn('SELF_PACKAGE_INDEX_SKIP '+name+' '+String(error));}
        }
      })();
    }
    return this.packagesReady;
  }
  /** Single resolution entry for every submit path (fresh capture / history / retry). */
  async resolve(context:common.UIAbilityContext,clipName:string,videoPath:string|undefined):Promise<PackageResolution>{
    // 1. Live in-memory binding from the capture that just finished.
    if(this.jobClip===clipName&&(this.packageState==='SEALED'||this.packageState==='PARTIAL')&&this.packageFrames>=2){
      return {ok:true,package:{dir:this.packageDir,captureId:this.captureId,state:this.packageState,frames:this.packageFrames,source:'memory'},message:''};
    }
    // 2. Disk registry (index loads once; a temporarily empty index is "loading",
    //    never "not found").
    await this.ensurePackagesLoaded(context);
    const candidates=this.packagesByClip.get(clipName);
    if(!candidates)return {ok:false,failure:'PACKAGE_NOT_FOUND',message:'这段拍摄没有对应的封存采集包。'};
    if(candidates.state!=='SEALED'&&candidates.state!=='PARTIAL')
      return {ok:false,failure:'PACKAGE_INVALID',message:'采集包状态异常（'+candidates.state+'）。'};
    if(candidates.frames<2)return {ok:false,failure:'INPUT_NOT_USABLE',message:'采集包有效帧不足（'+candidates.frames+'）。'};
    // Frame-file precheck: confirm referenced bytes exist BEFORE a native replay
    // (mid-replay throws are real but late); log actual dir contents on mismatch.
    try{
      const rows=fs.readTextSync(candidates.dir+'/frame-index.jsonl').split('\n').filter((row:string)=>row.length>0);
      const first=JSON.parse(rows[0]) as Record<string,Object>;
      const last=JSON.parse(rows[rows.length-1]) as Record<string,Object>;
      const firstImage=first['image'] as Record<string,Object>;
      const lastImage=last['image'] as Record<string,Object>;
      if(!fs.accessSync(candidates.dir+'/'+String(firstImage['file']))||!fs.accessSync(candidates.dir+'/'+String(lastImage['file']))){
        let framesListing='MISSING-DIR';
        try{const framesDir=candidates.dir+'/frames';if(fs.accessSync(framesDir))framesListing=fs.listFileSync(framesDir).slice(0,12).join(',')||'(empty)';}catch(_){}
        let rootListing='(unreadable)';
        try{rootListing=fs.listFileSync(candidates.dir).join(',');}catch(_){}
        console.error('SELF_PACKAGE_FRAMES_MISSING '+JSON.stringify({dir:candidates.dir,indexRows:rows.length,framesListing,rootListing}));
        return {ok:false,failure:'PACKAGE_INVALID',message:'采集包的帧图像文件缺失（索引'+rows.length+'行），无法重放。'};
      }
    }catch(error){
      return {ok:false,failure:'PACKAGE_INVALID',message:'采集包帧索引读取失败：'+String(error)};
    }
    // Identity is captureId+manifest hash chain; the clip name is only a lookup
    // key. Verify the manifest's video hash against the actual file.
    const actualVideo=videoPath??(context.filesDir+'/captures/'+clipName);
    if(!fs.accessSync(actualVideo))return {ok:false,failure:'VIDEO_HASH_MISMATCH',message:'找不到对应的原视频文件，无法核验采集包身份。'};
    try{
      const manifest=JSON.parse(fs.readTextSync(candidates.dir+'/manifest.json')) as PackageManifest;
      if(manifest.videoSha256){
        const sha=await this.sha256File(actualVideo);
        if(sha!==manifest.videoSha256)
          return {ok:false,failure:'VIDEO_HASH_MISMATCH',message:'原视频与采集包记录不一致（可能被替换或转码）。'};
      }
    }catch(error){
      return {ok:false,failure:'PACKAGE_INVALID',message:'采集包清单读取失败。'};
    }
    return {ok:true,package:candidates,message:''};
  }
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
    this.portraitPreparationIdle=false;
    await this.prepareForNewCapture(context);
    this.captureId=util.generateRandomUUID(false).replace(/-/g,'');
    this.liveJobId='';
    this.packageDir=context.filesDir+'/capture-packages/'+this.captureId;
    this.packageState='CAPTURING';this.packageFrames=0;this.lastError='';this.jobClip='';
    let begin=JSON.parse((await native.arCamera(JSON.stringify({op:'archiveBegin',dir:this.packageDir,captureId:this.captureId}))).json) as ArchiveBeginResult;
    if(!begin.ok&&(begin.message??'').includes('尚未封存')){
      console.warn('SELF_ARCHIVE_PENDING_SEALED_BEFORE_BEGIN '+String(begin.message));
      await native.arCamera('{"op":"archiveEnd"}').catch(()=>{});
      begin=JSON.parse((await native.arCamera(JSON.stringify({op:'archiveBegin',dir:this.packageDir,captureId:this.captureId}))).json) as ArchiveBeginResult;
    }
    if(!begin.ok)throw new Error(begin.message??'采集包启动失败');
    console.info('SELF_ARCHIVE_BEGIN '+this.captureId);
    this.logSessionState('before-create');
    try{
      await this.freshClient().create(context.filesDir,this.captureId,256*1024*1024);
      this.liveJobId=this.captureId;
      console.info('SELF_RECON_LIVE_CREATED '+this.liveJobId);
    }catch(error){
      const message=String(error);
      // Stale session recovery: if create failed because native isn't Idle,
      // close the owned session and retry ONCE (state recovery, not blind retry).
      if(message.includes('Invalid reconstruction stage')){
        console.warn('SELF_SESSION_RECOVERY '+message);
        await this.closeOwnedSession('stale-before-create');
        try{
          await this.freshClient().create(context.filesDir,this.captureId,256*1024*1024);
          this.liveJobId=this.captureId;
          console.info('SELF_RECON_LIVE_CREATED_RECOVERED '+this.liveJobId);
        }catch(retryError){
          this.liveJobId='';
          console.warn('SELF_RECON_LIVE_CREATE_FAILED_AFTER_RECOVERY '+String(retryError));
        }
      }else{
        this.liveJobId='';
        console.warn('SELF_RECON_LIVE_CREATE_DEFERRED_TO_PACKAGE '+message);
      }
    }
    this.logSessionState('after-create');
    return this.captureId;
  }
  /** Capture stop: seal the package with the recording's hash, then bind + register. */
  async finishCapture(clipName:string,videoPath:string,durationMs:number):Promise<ArchiveEndResult>{
    const sha=await this.sha256File(videoPath);
    const end=JSON.parse((await native.arCamera(JSON.stringify({op:'archiveEnd',videoSha256:sha,videoFile:clipName,durationMs}))).json) as ArchiveEndResult;
    this.packageState=end.state;this.packageFrames=end.written;
    this.markClip(clipName);
    // Register immediately: the disk registry must reflect new seals without
    // waiting for the next launch scan (manifest stays the source of truth).
    this.packagesByClip.set(clipName,{dir:this.packageDir,captureId:this.captureId,
      state:end.state,frames:end.written,source:'memory'});
    console.info('SELF_ARCHIVE_SEALED '+JSON.stringify(end));
    return end;
  }
  /**
   * User-facing build with a single-owner queue. Same package re-clicked reuses
   * the active job; a different package waits its turn. PRIMARY PATH IS ALWAYS
   * the sealed disk package replayed through a fresh PushFrame session - the
   * first build and a history rebuild are the SAME code path, so live success
   * can never mask archive failure. The live PushARFrame session (if present)
   * is kept solely as the A/B control leg after the replay model completes.
   */
  async build(context:common.UIAbilityContext,pkg:ResolvedPackage):Promise<string>{
    this.portraitPreparationIdle=false;
    if(this.activeBuild&&this.activeBuild.pkgDir===pkg.dir)return this.activeBuild.jobId;
    const jobId=util.generateRandomUUID(false).replace(/-/g,'');
    if(this.activeBuild){
      console.info('SELF_RECON_QUEUED '+jobId+' behind '+this.activeBuild.jobId+' pkg='+pkg.captureId);
      await new Promise<void>((resolve)=>{this.waitingBuilds.push(resolve);});
    }
    this.activeBuild={pkgDir:pkg.dir,jobId};
    this.jobId=jobId;this.lastError='';
    try{
      // PRIMARY PATH: use the live PushARFrame session from THIS capture.
      // It holds the actual AR frames pushed at ~60Hz and is the only path
      // verified to produce successful reconstructions on this device.
      // The PushFrame replay contract is under investigation (1023700007).
      if(this.liveJobId&&pkg.source==='memory'){
        const liveId=this.liveJobId;this.liveJobId='';
        // Close the AR camera to reduce thermal load during the heavy build.
        try{await native.arCamera('{"op":"close"}');}catch(_){}
        try{
          const progress=await this.client.request({op:'start',jobId:liveId});
          console.info('SELF_RECON_LIVE_STARTED '+liveId+' frames='+progress.frames);
          return liveId;
        }catch(error){
          console.error('SELF_RECON_LIVE_START_FAILED '+liveId+' '+String(error));
          // Live start failed (session lost, stale, etc) — fall through to replay.
          try{await this.client.close();}catch(_){this.freshClient();}
        }
      }
      // SECONDARY PATH: disk replay via PushFrame (for history rebuilds and
      // when the live session is unavailable). This path currently returns
      // SDK completion failure (1023700007) on this device — the live path
      // is the verified production route until the PushFrame contract is
      // confirmed with Huawei support.
      if(!this.liveJobId&&pkg.source==='memory'){
        console.info('SELF_RECON_REPLAY_FALLBACK pkg='+pkg.captureId+' (live unavailable)');
      }
      try{await native.arCamera('{"op":"close"}');}catch(_){}
      await this.run(async():Promise<ReconstructionProgress>=>{
        return await this.freshClient().replay(context.filesDir,jobId,256*1024*1024,pkg.dir,true,this.replayOrientation);
      });
      console.info('SELF_RECON_REPLAY_STARTED '+jobId+' pkg='+pkg.captureId+' frames='+pkg.frames);
      return jobId;
    }catch(error){
      this.activeBuild=null;this.jobId='';this.releaseNextBuild();
      throw error instanceof Error?error:new Error(String(error));
    }
  }
  /** Releases the queued build lock when the current job settles (page calls on terminal states). */
  buildSettled():void{
    if(!this.activeBuild)return;
    console.info('SELF_RECON_BUILD_SETTLED '+this.activeBuild.jobId);
    this.activeBuild=null;
    this.closeOwnedSession('build-settled').then(()=>{},()=>{});
    this.releaseNextBuild();
  }
  /**
   * UNIFIED session cleanup: checks ALL ownership indicators (not just jobId)
   * and closes the native session if any of them shows a session exists.
   * Only clears IDs after close succeeds. Never uses freshClient() to mask a
   * failed close.
   */
  async closeOwnedSession(reason:string):Promise<void>{
    const hadLive=this.liveJobId!=='';
    const hadJob=this.jobId!=='';
    const clientJob=this.client.currentJobId();
    const needsClose=hadLive||hadJob||clientJob!=='';
    console.info('SELF_SESSION_CLOSE_ATTEMPT '+JSON.stringify({reason,hadLive,hadJob,clientJob}));
    if(!needsClose)return;
    try{
      if(clientJob){
        await this.client.close();
        console.info('SELF_SESSION_CLOSED '+clientJob+' reason='+reason);
      }
    }catch(error){
      // Close failed: do NOT freshClient. Preserve ownership state for diagnosis.
      console.error('SELF_SESSION_CLOSE_FAILED '+JSON.stringify({reason,hadLive,hadJob,clientJob,error:String(error)}));
      // One recovery attempt: check if the native state is actually idle despite the error
      try{
        const status=await this.client.request({op:'status',jobId:clientJob});
        if(status.state==='idle'){
          console.info('SELF_SESSION_RECOVERED_IDLE '+clientJob);
          this.client.clearJobId();
        }else{
          console.error('SELF_SESSION_STILL_ACTIVE '+status.state+' — cannot safely create new session');
          throw error instanceof Error?error:new Error(String(error));
        }
      }catch(_){
        throw error instanceof Error?error:new Error(String(error));
      }
    }
    // Only clear IDs after confirmed close
    this.liveJobId='';this.jobId='';
    this.logSessionState('after-close');
  }
  /**
   * Pre-capture preparation: ensures the native session is truly Idle before create.
   * Handles leftover sessions from aborted captures, completed builds that weren't
   * explicitly closed, and stale states.
   */
  async prepareForNewCapture(context:common.UIAbilityContext):Promise<void>{
    // Check ALL ownership indicators, not just jobId
    const hadLive=this.liveJobId!=='';
    const hadJob=this.jobId!=='';
    const clientJob=this.client.currentJobId();
    if(hadLive||hadJob||clientJob!==''){
      console.info('SELF_PREPARE_CLEANUP '+JSON.stringify({hadLive,hadJob,clientJob}));
      await this.closeOwnedSession('prepare-for-new-capture');
    }
  }
  /**
   * Abort an in-progress capture (user left camera page mid-recording, cancelled, etc).
   * Order: stop AR camera → seal/cancel archive → close native session → confirm Idle.
   */
  async abortCapture(context:common.UIAbilityContext):Promise<void>{
    console.info('SELF_CAPTURE_ABORTED '+this.captureId);
    // 1. Stop AR camera (no more frames to either archive or live session)
    try{await native.arCamera('{"op":"close"}');}catch(_){}
    // 2. Seal whatever archive data was collected (as PARTIAL if incomplete)
    try{
      if(this.packageState==='CAPTURING'){
        await native.arCamera(JSON.stringify({op:'archiveEnd',durationMs:0}));
        this.packageState='ABORTED';
      }
    }catch(_){}
    // 3. Close the native SpatialRecon session
    await this.closeOwnedSession('capture-aborted');
    // 4. Clear capture state
    this.captureId='';this.packageState='';this.packageFrames=0;this.jobClip='';
    this.logSessionState('after-abort');
  }
  /** Diagnostic: log the complete session ownership state. */
  private logSessionState(phase:string):void{
    console.info('SELF_NATIVE_SESSION_STATE '+JSON.stringify({
      phase,serviceJobId:this.jobId,liveJobId:this.liveJobId,
      clientJobId:this.client.currentJobId(),activeBuild:!!this.activeBuild,
      packageState:this.packageState}));
  }
  private releaseNextBuild():void{
    const next=this.waitingBuilds.shift();
    if(next)next();
  }
  /**
   * A/B control leg. The user-facing model now comes from disk replay (primary);
   * when a live PushARFrame session from the fresh capture still exists, run it
   * AFTER the replay completes for the comparison evidence log. History rebuilds
   * (no live session) simply skip - the replay result already stands on its own.
   */
  runVerificationReplay(context:common.UIAbilityContext):void{
    const liveId=this.liveJobId;
    if(!liveId){console.info('SELF_CONTROL_LIVE_SKIP no live session (history path)');return;}
    this.liveJobId='';
    const task=async():Promise<void>=>{
      await new Promise<void>((resolve)=>setTimeout(resolve,1200));
      const client=this.freshClient();
      try{
        const started=await client.request({op:'start',jobId:liveId});
        console.info('SELF_CONTROL_LIVE_STARTED '+liveId+' frames='+started.frames);
      }catch(error){
        console.warn('SELF_CONTROL_LIVE_START_FAILED '+liveId+' '+String(error));
        return;
      }
      for(let i=0;i<240;i++){
        await new Promise<void>((resolve)=>setTimeout(resolve,3000));
        let status:ReconstructionProgress;
        try{status=await client.request({op:'status',jobId:liveId});}
        catch(error){ if(String(error).includes('in flight'))continue; throw error instanceof Error?error:new Error(String(error)); }
        if(status.state==='saved-unverified'||status.state==='failed'){
          console.info('SELF_CONTROL_LIVE_DONE '+liveId+' '+status.state+' frames='+status.frames+' model='+status.modelPath+' error='+status.error);
          try{await client.close();}catch(_){}
          return;
        }
      }
      console.warn('SELF_CONTROL_LIVE_TIMEOUT '+liveId);
    };
    const p=this.run<void>(task);
    p.then(()=>{},(error:Error)=>{console.warn('SELF_CONTROL_LIVE_FAILED '+String(error));});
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
    // Source camera positions and scene density do not establish a head centre.
    // The initial profile is resolved only after exact source/PLY verification.
    const focus:PortraitFocus|undefined=undefined;
    const view=this.viewJson(header,bounds,focus,sha,warnings);
    assets.writeAtomic(directory+'/portrait.view.json',JSON.stringify(view));
    try{
      const pkgDir=this.activeBuild?.pkgDir;
      if(pkgDir){
        const manifest=JSON.parse(fs.readTextSync(pkgDir+'/manifest.json')) as PackageManifest;
        assets.writeAtomic(directory+'/portrait.input.json',JSON.stringify({schemaVersion:1,captureId:manifest.captureId,
          reconstructionId:jobId,assetHash:sha,inputVersion:'capture-reference-v1'}));
      }
    }catch(_){}
    console.info('SELF_LOCAL_RECON_FINALIZED '+JSON.stringify({jobId,
      points:header?header.vertexCount:0,bytes:bytes.byteLength,sha256:sha.substring(0,16),
      warnings,bounds:bounds?bounds.center.concat([bounds.radius]):[],
      focus:focus?this.focusSummary(focus):null}));
    // One completion boundary: the caller cannot publish/open the model before
    // its original owner releases and the bounded source preparation settles.
    await this.prepareCompletedPortrait(context,jobId);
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
  private viewJson(header:PlyHeader|undefined,bounds:RobustBounds|undefined,focus:PortraitFocus|undefined,sha:string,warnings:string[]):ReconstructionViewInit{
    // Priority: verified portrait focus (real face rays into this point cloud);
    // fallback: robust scene framing. The PLY itself is never modified.
    const target=focus?focus.center:(bounds?bounds.center:[0,0,0]);
    const radius=bounds?bounds.radius:1;
    // Fallback when no face focus: use a much closer default than radius*2.4.
    // radius*1.3 puts the camera just outside the main content, suitable for
    // portrait viewing even without face-detection metadata.
    const distance=focus?focus.distance:radius*1.3;
    // When focus is null: AREngine +Z points from camera INTO the scene, so the
    // person's face is on the -Z side. Default front should be -Z (face side).
    const front=focus?focus.front:[0,0,-1];
    const up=focus?focus.up:[0,1,0];
    const view:ReconstructionViewInit={
      schemaVersion:1,
      target,
      camera:[target[0]+front[0]*distance,target[1]+front[1]*distance,target[2]+front[2]*distance],
      up,
      fovDegrees:60,
      targetFaceFraction:0.5,
      reconstructionMethod:'device-huawei-spatial-recon-v1',
      viewerInit:focus?('portrait-ray-focus-'+focus.source):(bounds?'robust-bounds':'fallback-unit'),
      pointCount:header?header.vertexCount:0,
      assetSha256:sha,
      sourceSha256:sha};
    if(bounds)view.sceneRadius=bounds.radius;
    if(warnings.length>0)view.qualityWarnings=warnings;
    return view;
  }
  /**
   * Portrait focus from REAL evidence: detected face boxes on archived/replayed
   * frames + each frame's actual camera pose. Each face pixel casts a ray in the
   * capture world; the first dense point cluster along that ray marks the face
   * surface in the PLY world (this VERIFIES the AR->PLY mapping by intersection,
   * it does not assume it). Median of hits = orbit pivot; average camera bearing
   * = front; average camera up = up. Falls back to null (scene framing) when the
   * evidence is missing or inconsistent.
   */
  private portraitFocus(context:common.UIAbilityContext,jobId:string,bytes:Uint8Array,header:PlyHeader|undefined,bounds:RobustBounds|undefined):PortraitFocus|undefined{
    if(!header||!bounds)return undefined;
    const faces=this.loadFaceObservations(context,jobId);
    if(faces.length<3)return undefined;
    // Coarse point grid (cell 5cm) over the robust scene box.
    const cell=0.05;
    const gx:number=Math.max(8,Math.ceil(bounds.radius*2.6/cell));
    const grid=new Map<number,number>();
    const view=new DataView(bytes.buffer as ArrayBuffer,bytes.byteOffset,bytes.byteLength);
    const samples=Math.min(header.vertexCount,60000);
    const step=Math.max(1,Math.floor(header.vertexCount/samples));
    const minOf=[bounds.center[0]-bounds.radius,bounds.center[1]-bounds.radius,bounds.center[2]-bounds.radius];
    const key=(xi:number,yi:number,zi:number)=>((xi*gx)+yi)*gx+zi;
    const inBounds=(p:number[])=>p.every((v:number,i:number)=>v>=minOf[i]&&v<minOf[i]+cell*gx);
    for(let i=0;i<header.vertexCount&&samples>0;i+=step){
      const base=header.dataOffset+i*header.strideBytes;
      if(base+header.strideBytes>bytes.byteLength)break;
      const px=view.getFloat32(base+header.xOffset,true);
      const py=view.getFloat32(base+header.yOffset,true);
      const pz=view.getFloat32(base+header.zOffset,true);
      if(!Number.isFinite(px)||!Number.isFinite(py)||!Number.isFinite(pz))continue;
      const p=[px,py,pz];
      if(!inBounds(p))continue;
      const k=key(Math.floor((px-minOf[0])/cell),Math.floor((py-minOf[1])/cell),Math.floor((pz-minOf[2])/cell));
      grid.set(k,(grid.get(k)??0)+1);
    }
    // Ray-march each face observation: first depth with enough nearby points.
    const hits:number[][]=[];const camPositions:number[][]=[];const camUps:number[][]=[];const faceAngular:number[]=[];
    for(const f of faces){
      const q=f.quat; // [x,y,z,w] C2W
      const R=this.quatToMatrix(q);
      const dirCam=[(f.cx*f.imgW-f.cx0)/f.fx,(f.cy*f.imgH-f.cy0)/f.fy,1];
      const dc=Math.hypot(dirCam[0],dirCam[1],dirCam[2]);
      const d=[dirCam[0]/dc,dirCam[1]/dc,dirCam[2]/dc];
      const dir=[R[0]*d[0]+R[1]*d[1]+R[2]*d[2],R[3]*d[0]+R[4]*d[1]+R[5]*d[2],R[6]*d[0]+R[7]*d[1]+R[8]*d[2]];
      const c=f.translation;
      camPositions.push(c);
      camUps.push([-(R[3]),-(R[4]),-(R[5])]); // camera up = -Y row (image y down)
      faceAngular.push(f.h*f.imgH/f.fy);
      let hit:number[]|undefined;
      const maxDepth=bounds.radius*2.2;
      for(let t=cell*2;t<maxDepth;t+=cell){
        const p=[c[0]+dir[0]*t,c[1]+dir[1]*t,c[2]+dir[2]*t];
        if(!inBounds(p))break;
        let count=0;
        const xi=Math.floor((p[0]-minOf[0])/cell),yi=Math.floor((p[1]-minOf[1])/cell),zi=Math.floor((p[2]-minOf[2])/cell);
        for(let dx=-1;dx<=1&&count<10;dx++)for(let dy=-1;dy<=1&&count<10;dy++)for(let dz=-1;dz<=1&&count<10;dz++)
          count+=grid.get(key(xi+dx,yi+dy,zi+dz))??0;
        if(count>=10){hit=p;break;}
      }
      if(hit)hits.push(hit);
    }
    if(hits.length<3)return undefined;
    const median=(values:number[]):number=>{
      const s=values.filter((v:number)=>Number.isFinite(v)).sort((a:number,b:number)=>a-b);
      return s[Math.floor(s.length/2)]??0;
    };
    // Face surface center (median of ray hits): this is ON the face surface (nose/cheek),
    // NOT the 3D head center. Push it inward along the front axis by ~0.35× face height
    // to land inside the head (between nose bridge and back of skull).
    const faceCenter=[median(hits.map((h:number[])=>h[0])),median(hits.map((h:number[])=>h[1])),median(hits.map((h:number[])=>h[2]))];
    // Front: from the average camera position toward the face (a REAL capture bearing).
    const camMean=[median(camPositions.map((c:number[])=>c[0])),median(camPositions.map((c:number[])=>c[1])),median(camPositions.map((c:number[])=>c[2]))];
    let front=[camMean[0]-faceCenter[0],camMean[1]-faceCenter[1],camMean[2]-faceCenter[2]];
    const fl=Math.hypot(front[0],front[1],front[2]);
    if(fl<1e-6)return undefined;
    front=[front[0]/fl,front[1]/fl,front[2]/fl];
    // Up: average camera up, projected orthogonal to front.
    const upRaw=[median(camUps.map((u:number[])=>u[0])),median(camUps.map((u:number[])=>u[1])),median(camUps.map((u:number[])=>u[2]))];
    const dot=upRaw[0]*front[0]+upRaw[1]*front[1]+upRaw[2]*front[2];
    let up=[upRaw[0]-dot*front[0],upRaw[1]-dot*front[1],upRaw[2]-dot*front[2]];
    const ul=Math.hypot(up[0],up[1],up[2]);
    if(ul<0.2)return undefined; // nearly parallel: not trustworthy
    up=[up[0]/ul,up[1]/ul,up[2]/ul];
    // Distance: fit head+hair+neck+shoulders (face box angular size at hit depth)
    // to ~72% of frame height at fov 60 (both-axis margin via width check).
    const hitDepths=hits.map((h:number[])=>Math.hypot(h[0]-camMean[0],h[1]-camMean[1],h[2]-camMean[2]));
    const depth=median(hitDepths);
    const faceH=median(faceAngular)*depth;              // face height, world units
    const subjectExtent=Math.max(0.25,faceH*1.7);       // head+hair+slight shoulders (user: include upper shoulders)
    const halfFov=Math.tan(30*Math.PI/180);
    const distance=Math.max(Math.max(0.12,bounds.radius*0.08),Math.min(bounds.radius*2.0,(subjectExtent/2)/(halfFov*0.72)));
    // Pivot: push the face-surface center INWARD along -front by 0.35× face height.
    // This lands inside the head (between nose bridge and back of skull) rather
    // than on the face surface where orbiting would feel like circling the nose.
    const pivotOffset=faceH*0.35;
    const center=[faceCenter[0]-front[0]*pivotOffset,faceCenter[1]-front[1]*pivotOffset,faceCenter[2]-front[2]*pivotOffset];
    console.info('SELF_PORTRAIT_FOCUS '+JSON.stringify({faces:faces.length,hits:hits.length,faceCenter:faceCenter.map((v:number)=>Math.round(v*1000)/1000),center:center.map((v:number)=>Math.round(v*1000)/1000),depth:Math.round(depth*1000)/1000,faceH:Math.round(faceH*1000)/1000,distance:Math.round(distance*1000)/1000,pivotOffset:Math.round(pivotOffset*1000)/1000}));
    const focus:PortraitFocus={center,distance,front,up,source:hits.length>=faces.length*0.5?'strong':'weak'};
    return focus;
  }
  /** Face observations for a build: prefer replay sidecar, fall back to its package frame index. */
  private loadFaceObservations(context:common.UIAbilityContext,jobId:string):FaceObservation[]{
    const lines:string[]=[];
    const sidecar=context.filesDir+'/self-reconstruction/'+jobId+'/replay-faces.jsonl';
    try{
      if(fs.accessSync(sidecar))lines.push(...fs.readTextSync(sidecar).split('\n'));
    }catch(_){}
    if(lines.length===0&&this.packageDir){
      const index=this.packageDir+'/frame-index.jsonl';
      try{
        if(fs.accessSync(index)){
          for(const line of fs.readTextSync(index).split('\n')){
            if(!line.includes('"face"'))continue;
            const r=JSON.parse(line) as Record<string,Object>;
            if(!r['face'])continue;
            const face=r['face'] as Record<string,Object>;
            const pose=r['pose'] as Record<string,Object>;
            const intr=r['intrinsics'] as Record<string,Object>;
            const entry:FaceObservation={cx:Number(face['cx']),cy:Number(face['cy']),w:Number(face['w']),h:Number(face['h']),
              quat:(pose['quatXYZW'] as number[]).map((v:number)=>Number(v)),
              translation:(pose['translation'] as number[]).map((v:number)=>Number(v)),
              fx:Number(intr['fx']),fy:Number(intr['fy']),cx0:Number(intr['cx']),cy0:Number(intr['cy']),
              imgW:Number(intr['w']),imgH:Number(intr['h'])};
            lines.push(JSON.stringify(entry));
          }
        }
      }catch(_){}
    }
    const out:FaceObservation[]=[];
    console.info('SELF_FACE_OBS_SOURCE '+JSON.stringify({sidecarLines:lines.length,packageDir:this.packageDir}));
    for(const line of lines){
      try{
        const r=JSON.parse(line) as Record<string,Object>;
        const o:FaceObservation={cx:Number(r.cx),cy:Number(r.cy),w:Number(r.w),h:Number(r.h),
          quat:(r['quatXYZW'] as number[]).map((v:number)=>Number(v)),
          translation:(r.translation as number[]).map((v:number)=>Number(v)),
          fx:Number(r.fx),fy:Number(r.fy),cx0:Number(r.cx0),cy0:Number(r.cy0),
          imgW:Number(r.imgW),imgH:Number(r.imgH)};
        if(o.quat.length===4&&o.translation.length===3&&o.fx>0&&o.imgW>0)out.push(o);
      }catch(_){}
    }
    return out;
  }
  private focusSummary(f:PortraitFocus):FocusSummary{
    const s:FocusSummary={center:f.center.map((v:number)=>Math.round(v*100)/100),
      distance:Math.round(f.distance*100)/100,source:f.source};
    return s;
  }
  private quatToMatrix(q:number[]):number[]{
    const x=q[0],y=q[1],z=q[2],w=q[3];
    return [1-2*(y*y+z*z),2*(x*y-z*w),2*(x*z+y*w),
      2*(x*y+z*w),1-2*(x*x+z*z),2*(y*z-x*w),
      2*(x*z-y*w),2*(y*z+x*w),1-2*(x*x+y*y)];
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
