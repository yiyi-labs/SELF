import { SelfTransferCameraSession,parseWebCameraResult } from '../transfer/SelfTransferCamera';
import { SelfViewerState } from '../transfer/SelfTransferContract';
import { fileIo as fs } from '@kit.CoreFileKit';
import { webview } from '@kit.ArkWeb';
import { common } from '@kit.AbilityKit';
import { image } from '@kit.ImageKit';
import { util } from '@kit.ArkTS';
import { HuaweiPortraitVisionService } from '../services/HuaweiPortraitVisionService';
import { LocalReconstructionService } from '../services/LocalReconstructionService';
import { RendererBridge, Envelope, MessagePayload, GsViewSnapshot, GsFaceBox, GsFacePoint } from '../bridge/RendererBridge';

export interface GsSelection {regionId:string;count:number;total:number;x:number;y:number;}
export interface GsCapture {width:number;height:number;images:number;view?:GsViewSnapshot;}
interface PendingDetect {snapshotId:string;width:number;height:number;
  focusRunId:string;transferId:string;cameraKey:string;layoutId:string;}
interface ProfileSidecar {schemaVersion:number;savedAt:number;assetId:string;
  focusRunId:string;viewer:string;portraitView:Record<string,Object>;}
const PORTRAIT_ATTEMPT_VERSION:string='source-reference-r4-pitch-fallback-20261006';

/** App-private 3DGS bytes served only to the bundled, offline viewer. */
@Component
export struct GaussianPortraitSurface {
  @Prop gaussianPath:string='';
  @Prop viewPath:string='';
  @Prop previewMode:boolean=false;
  @Prop preparePortrait:boolean=false;
  @Prop @Watch('languageChanged') language:string='zh';
  @Prop @Watch('commandChanged') editCommand:string='';
  onReady:()=>void=()=>{};
  onFailure:(message:string)=>void=()=>{};
  onEditFailure:(message:string)=>void=()=>{};
  onInteraction:()=>void=()=>{};
  onSelection:(selection:GsSelection,mask:ArrayBuffer)=>void=()=>{};
  onCapture:(clean:ArrayBuffer,annotated:ArrayBuffer,width:number,height:number,view?:GsViewSnapshot)=>void=()=>{};
  onViewSnapshot:(view:GsViewSnapshot)=>void=()=>{};
  onApplied:(action:string)=>void=()=>{};
  onBackgroundTone:(light:boolean)=>void=()=>{};
  private controller:webview.WebviewController=new webview.WebviewController();
  private bridge:RendererBridge=new RendererBridge();
  private selection:GsSelection|undefined=undefined;
  private capture:GsCapture|undefined=undefined;
  private clean:ArrayBuffer|undefined=undefined;
  private lastCommand:string='';
  private arrivalTaken:boolean=false;
  private arrivalView:SelfViewerState|undefined=undefined;
  private transferCapture=async ():Promise<SelfViewerState>=>{
    let timer:number=-1;
    try{return await Promise.race([
      this.controller.runJavaScript('JSON.stringify(window.selfTransferCurrentView())').then((text:string)=>parseWebCameraResult(text)),
      new Promise<SelfViewerState>((_resolve,reject)=>{timer=setTimeout(()=>reject(new Error('视角读取超时')),1500);})
    ]);}finally{if(timer>=0)clearTimeout(timer);}
  };
  private pendingDetect:PendingDetect|undefined=undefined;
  private detectBusy:boolean=false;
  private disposed:boolean=false;
  private visionEndRequested:boolean=false;
  private portraitVision:HuaweiPortraitVisionService=new HuaweiPortraitVisionService(
    ()=>!this.disposed&&LocalReconstructionService.shared().isPortraitAnalysisIdle(),
    ()=>LocalReconstructionService.shared().mayReleasePortraitVision());
  private static fnv1a32(bytes:Uint8Array):number{
    let h:number=0x811c9dc5|0;
    for(let i=0;i<bytes.length;i++){h=(h^bytes[i])|0;h=Math.imul(h,0x01000193)|0;}
    return h>>>0;
  }
  private snapshotDumpCount:number=0;
  private portraitSources(assetHash:string):Record<string,Object>|undefined{
    try{
      const path=this.viewPath.substring(0,this.viewPath.lastIndexOf('/'))+'/portrait.sources.json';
      if(!fs.accessSync(path)||fs.statSync(path).size>131072)return undefined;
      const report=JSON.parse(fs.readTextSync(path)) as Record<string,Object>;
      if(report['assetHash']===assetHash&&report['status']==='SOURCE_REFERENCES_READY_PLY_CONTRACT_UNVERIFIED')return report;
    }catch(_){}
    return undefined;
  }
  private portraitInputVersion(assetHash:string):string{
    const source=this.portraitSources(assetHash);
    return source?String(source['inputVersion'])+'|hms26-w2c-cv-resize-v1':'';
  }
  aboutToDisappear():void{SelfTransferCameraSession.unregister(this.bridge.assetId,this.transferCapture);this.disposed=true;this.portraitVision.invalidate();if(!this.detectBusy)this.portraitVision.end().catch(()=>{});this.bridge.dispose();this.clean=undefined;this.selection=undefined;this.capture=undefined;this.pendingDetect=undefined;}

  private commandChanged():void {
    if(!this.bridge.ready||!this.editCommand||this.editCommand===this.lastCommand)return;
    try{this.bridge.send('GS_COMMAND',JSON.parse(this.editCommand) as MessagePayload);this.lastCommand=this.editCommand;}
    catch(error){this.onFailure('这次操作暂时无法继续：'+String(error));}
  }
  private pushLanguage():void{
    try{this.controller.runJavaScript('window.selfViewerLanguage&&selfViewerLanguage('+JSON.stringify(this.language)+')');}catch(_){}
  }
  private languageChanged():void{this.pushLanguage();}
  /** Post-capture CoreVision detection; never creates a camera/session. */
  private async runPendingDetect(bytes:ArrayBuffer):Promise<void>{
    const pending=this.pendingDetect;
    this.pendingDetect=undefined;
    if(!pending)return;
    if(this.detectBusy){
      try{this.bridge.send('DETECT_RESULT',{snapshotId:pending.snapshotId,
        focusRunId:pending.focusRunId,transferId:pending.transferId,busy:true,faces:[]});}catch(_){}
      return;
    }
    if(bytes.byteLength!==pending.width*pending.height*4){
      try{this.bridge.send('DETECT_RESULT',{snapshotId:pending.snapshotId,
        focusRunId:pending.focusRunId,transferId:pending.transferId,busy:true,faces:[],
        layoutId:'byte-length-mismatch'});}catch(_){}
      console.error('SELF_GS_SNAPSHOT_LEN_MISMATCH '+pending.snapshotId+' '+bytes.byteLength);
      return;
    }
    this.detectBusy=true;
    let pixel:image.PixelMap|undefined=undefined;
    try{
      // One-time diagnostic dump of the first two snapshots (raw RGBA, device
      // files only): lets on-device investigations verify what the detector
      // actually saw without any image leaving the device.
      if(AppStorage.get<string>('selfPortraitRenderDiagnostic')===this.bridge.assetId&&this.snapshotDumpCount<2){
        this.snapshotDumpCount++;
        try{
          const hostContext=this.getUIContext().getHostContext() as common.UIAbilityContext;
          const dump=fs.openSync(hostContext.filesDir+'/snapshot-debug-'+pending.snapshotId+'.rgba',
            fs.OpenMode.READ_WRITE|fs.OpenMode.CREATE|fs.OpenMode.TRUNC);
          try{fs.writeSync(dump.fd,bytes);}finally{fs.closeSync(dump);}
          console.info('SELF_GS_SNAPSHOT_DUMP '+pending.snapshotId+' '+pending.width+'x'+pending.height+' '+bytes.byteLength);
        }catch(error){console.warn('SELF_GS_SNAPSHOT_DUMP_FAILED '+String(error));}
      }
      if(!this.portraitVision.initialized&&!await this.portraitVision.begin())throw new Error('VISION_UNSUPPORTED_OR_NOT_IDLE');
      pixel=await image.createPixelMap(bytes,{size:{width:pending.width,height:pending.height},srcPixelFormat:image.PixelMapFormat.RGBA_8888,pixelFormat:image.PixelMapFormat.RGBA_8888});
      const detected=await this.portraitVision.detect(pixel);
      if(detected===null)throw new Error('VISION_BUDGET_OR_CANCELLED');
      const faces:GsFaceBox[]=[];
      for(const face of detected){
        const landmarks:GsFacePoint[]=[];
        for(const point of face.points)landmarks.push({x:point.x/pending.width,y:point.y/pending.height});
        faces.push({x:face.left/pending.width,y:face.top/pending.height,width:face.width/pending.width,height:face.height/pending.height,
          confidence:face.probability,yaw:face.yaw,pitch:face.pitch,roll:face.roll,block:face.block,landmarks});
      }
      console.info('SELF_GS_SNAPSHOT_DETECT '+JSON.stringify({snapshotId:pending.snapshotId,
        faces:faces.length,api:'CoreVisionKit.faceDetector'}));
      // Identity + FNV-1a echo: the viewer can prove the bytes it sent are the
      // bytes this detection ran on (bridge integrity per shot).
      this.bridge.send('DETECT_RESULT',{snapshotId:pending.snapshotId,
        focusRunId:pending.focusRunId,transferId:pending.transferId,
        faces,rawFaces:faces.length,layoutId:'corevision-5:v1:left-eye,right-eye,nose,left-mouth,right-mouth',
        fnv:GaussianPortraitSurface.fnv1a32(new Uint8Array(bytes))});
    }catch(error){
      console.error('SELF_GS_SNAPSHOT_DETECT_FAILED '+String(error));
      try{this.bridge.send('DETECT_RESULT',{snapshotId:pending.snapshotId,
        focusRunId:pending.focusRunId,transferId:pending.transferId,detectionError:String(error),faces:[]});}catch(_){}
    }finally{
      if(pixel){try{await pixel.release();}catch(error){console.warn('SELF_PORTRAIT_PIXEL_RELEASE '+String(error));}}
      this.detectBusy=false;
      if(this.disposed||this.visionEndRequested){try{await this.portraitVision.end();}catch(error){console.warn('SELF_PORTRAIT_VISION_RELEASE '+String(error));}}
    }
  }
  /** FNV-1a 32 over the received bytes (mirrors the viewer-side helper). */
  private static fnv(bytes:Uint8Array):number{
    let h:number=0x811c9dc5|0;
    for(let i=0;i<bytes.length;i++){h=(h^bytes[i])|0;h=Math.imul(h,0x01000193)|0;}
    return h>>>0;
  }
  /** Persist the compact portrait profile the viewer derived from THIS ply:
   *  full detail to the sidecar, and a merged view.json so the next open
   *  starts framed without re-running localization. view.json must stay
   *  within the 4KB serving guard — oversized merges keep the sidecar only. */
  private persistPortraitProfile(portraitView:Record<string,Object>,focusRunId:string):void{
    try{
      const directory=this.viewPath.substring(0,this.viewPath.lastIndexOf('/'));
      if(!directory)return;
      const envelope:ProfileSidecar={schemaVersion:2,savedAt:Date.now(),assetId:this.bridge.assetId,
        focusRunId:focusRunId,viewer:'portrait-focus-v2',portraitView:portraitView};
      this.writeTextAtomic(directory+'/portrait.profile.json',JSON.stringify(envelope));
      if(fs.accessSync(this.viewPath)){
        const merged=JSON.parse(fs.readTextSync(this.viewPath)) as Record<string,Object>;
        const previous=merged['portraitView'] as Record<string,Object>|undefined;
        // Legacy/unverified block: back it up once, then replace. Verified
        // blocks are simply superseded by the newer run.
        if(previous&&previous['verified']!==true){
          this.writeTextAtomic(directory+'/portrait.view.pre-contract.bak.json',
            JSON.stringify({portraitView:previous}));
        }
        merged['portraitView']=portraitView;
        const text=JSON.stringify(merged);
        const bytes=GaussianPortraitSurface.utf8Bytes(text);
        if(bytes<=3800){
          this.writeTextAtomic(this.viewPath,text);
          console.info('SELF_GS_PROFILE_SAVED '+JSON.stringify({run:focusRunId,viewBytes:bytes,dir:directory}));
        }else{
          console.warn('SELF_GS_PROFILE_VIEW_SKIPPED bytes '+bytes);
        }
      }
    }catch(error){console.error('SELF_GS_PROFILE_SAVE_FAILED '+String(error));}
  }
  /** UTF-8 byte length without external APIs (profile content is ASCII-safe;
   *  multi-byte sequences counted explicitly). */
  private static utf8Bytes(text:string):number{
    return new util.TextEncoder().encodeInto(text).byteLength;
  }
  private writeTextAtomic(path:string,text:string):void{
    const temporary=path+'.tmp';
    const file=fs.openSync(temporary,fs.OpenMode.READ_WRITE|fs.OpenMode.CREATE|fs.OpenMode.TRUNC);
    try{
      fs.writeSync(file.fd,text);
      fs.fsyncSync(file.fd);
    }finally{fs.closeSync(file);}
    fs.renameSync(temporary,path);
  }
  private connected():void {
    this.disposed=false;
    const match=/\/models\/([a-f0-9]{32})\//.exec(this.gaussianPath.replace(/\\/g,'/'));
    if(!match){this.onFailure('个人模型路径不正确');return;}
    this.bridge.assetId=match[1];this.bridge.assetVersion=match[1];
    this.lastCommand='';
    SelfTransferCameraSession.register(this.bridge.assetId,this.transferCapture);
    this.bridge.onMessage=(message:Envelope)=>{
      if(message.type==='GS_PREPARATION_STARTED'&&message.payload.text){
        let accepted:boolean=false;
        try{
          const attempt=JSON.parse(message.payload.text) as Record<string,Object>;
          const view=JSON.parse(fs.readTextSync(this.viewPath)) as Record<string,Object>;
          const attemptPath=this.viewPath.substring(0,this.viewPath.lastIndexOf('/'))+'/portrait.attempt.json';
          const diagnostic=AppStorage.get<string>('selfPortraitRenderDiagnostic')===this.bridge.assetId;
          let previousSameAsset:boolean=false;
          if(fs.accessSync(attemptPath)){
            try{const previous=JSON.parse(fs.readTextSync(attemptPath)) as Record<string,Object>;
              previousSameAsset=previous['assetHash']===view['assetSha256']&&String(previous['inputVersion']||'')===this.portraitInputVersion(String(view['assetSha256']))&&previous['attemptVersion']===PORTRAIT_ATTEMPT_VERSION;}catch(_){}
          }
          if(attempt['assetHash']===view['assetSha256']&&(!previousSameAsset||diagnostic)){
            this.writeTextAtomic(attemptPath,message.payload.text);accepted=true;
          }
        }catch(_){}
        try{this.bridge.send('GS_PREPARATION_ACK',{focusRunId:message.payload.focusRunId,busy:!accepted});}catch(_){}
        return;
      }
      if(message.type==='GS_PREPARATION_FINISHED'&&message.payload.text){
        try{
          const attempt=JSON.parse(message.payload.text) as Record<string,Object>;
          const view=JSON.parse(fs.readTextSync(this.viewPath)) as Record<string,Object>;
          if(attempt['assetHash']===view['assetSha256']&&attempt['resolverVersion']===2)
            this.writeTextAtomic(this.viewPath.substring(0,this.viewPath.lastIndexOf('/'))+'/portrait.attempt.json',message.payload.text);
        }catch(_){}
        return;
      }
      if(message.type==='GS_FOCUS_DIAGNOSTIC'&&message.payload.text){
        const context=this.getUIContext().getHostContext() as common.UIAbilityContext;
        const run=message.payload.focusRunId||'';
        try{if(/^run-[0-9]+-[0-9]+$/.test(run))this.writeTextAtomic(context.filesDir+'/portrait-render-r2-'+this.bridge.assetId+'-'+run+'.json',message.payload.text);}catch(_){}
        return;
      }
      if(message.type==='GS_FOCUS_END'){
        this.visionEndRequested=true;this.portraitVision.invalidate();
        if(!this.detectBusy)this.portraitVision.end().catch(()=>{});
        return;
      }
      if(message.type==='READY'){this.commandChanged();}
      if(message.type==='GS_PRESENTABLE'){this.onReady();this.commandChanged();}
      if(message.type==='GS_FAILED')this.onEditFailure(message.payload.message||'圈选暂时不可用');
      if(message.type==='GS_DETECT_REQUEST'){
        const payload=message.payload;
        if(payload.snapshotId&&payload.width&&payload.height){
          const pending:PendingDetect={snapshotId:payload.snapshotId,width:payload.width,height:payload.height,
            focusRunId:payload.focusRunId||'',transferId:payload.transferId||'',
            cameraKey:payload.cameraKey||'',layoutId:payload.layout||''};
          this.pendingDetect=pending;
        }
        return;
      }
      if(message.type==='GS_PROFILE'){
        try{
          const portraitView=message.payload.portraitView as Record<string,Object>|undefined;
          const current=JSON.parse(fs.readTextSync(this.viewPath)) as Record<string,Object>;
          if(portraitView&&portraitView['verified']===true&&portraitView['resolverVersion']===2&&portraitView['assetHash']===current['assetSha256'])
            this.persistPortraitProfile(portraitView,String(message.payload.focusRunId||''));
        }catch(_){} // optional persistence never changes MODEL_READY
        return;
      }
      if(message.type==='GS_PITCH_FALLBACK'){
        try{
          const fallback=message.payload.portraitView as Record<string,Object>|undefined;
          const view=JSON.parse(fs.readTextSync(this.viewPath)) as Record<string,Object>;
          if(fallback&&fallback['verified']===false&&fallback['pitchLimited']===true&&fallback['resolverVersion']===2&&
             fallback['assetHash']===view['assetSha256']&&fallback['attemptVersion']===PORTRAIT_ATTEMPT_VERSION){
            this.writeTextAtomic(this.viewPath.substring(0,this.viewPath.lastIndexOf('/'))+'/portrait.fallback.json',JSON.stringify(fallback));
          }
        }catch(_){}
        return;
      }
      if(message.type==='GS_SELECTION'&&message.payload.count!==undefined&&message.payload.total!==undefined&&
        message.payload.x!==undefined&&message.payload.y!==undefined)
        this.selection={regionId:message.payload.regionId||'gs-selected',count:message.payload.count,total:message.payload.total,x:message.payload.x,y:message.payload.y};
      if(message.type==='GS_CAPTURE'&&message.payload.width!==undefined&&message.payload.height!==undefined&&message.payload.images!==undefined)
        this.capture={width:message.payload.width,height:message.payload.height,images:message.payload.images,view:message.payload.gsView};
      if(message.type==='GS_VIEW'&&message.payload.gsView)this.onViewSnapshot(message.payload.gsView);
      if(message.type==='GS_APPLIED')this.onApplied(message.payload.action||'');
      if(message.type==='GS_TONE'&&message.payload.light!==undefined)this.onBackgroundTone(message.payload.light);
    };
    this.bridge.onBytes=(kind:string,bytes:ArrayBuffer,transferId:string)=>{
      if(kind==='gs-snapshot'){
        if(this.pendingDetect&&this.pendingDetect.transferId===transferId)this.runPendingDetect(bytes);
        return;
      }
      if(kind==='gs-mask'&&this.selection){
        const selection=this.selection;this.selection=undefined;
        if(bytes.byteLength!==selection.total)return;
        this.onSelection(selection,bytes);
      }
      if(kind==='gs-clean')this.clean=bytes;
      if(kind==='gs-annotated'&&this.clean&&this.capture){
        this.onCapture(this.clean,bytes,this.capture.width,this.capture.height,this.capture.view);
        this.clean=undefined;this.capture=undefined;
      }
    };
    this.bridge.attach(this.controller);
    this.pushLanguage();
  }

  private intercept(event:OnInterceptRequestEvent):WebResourceResponse|null {
    const url=event.request.getRequestUrl();
    if(url!=='https://self.local/portrait.gaussian.ply'&&url!=='https://self.local/portrait.view.json')return null;
    try {
      const isView=url.endsWith('.json');
      const path=isView?this.viewPath:this.gaussianPath;
      const file=fs.openSync(path,fs.OpenMode.READ_ONLY);
      let bytes:ArrayBuffer;
      try {
        const size=fs.statSync(file.fd).size;
        if(size<(isView?128:4096)||size>(isView?4096:256*1024*1024))throw new Error('个人立体资产大小异常');
        bytes=new ArrayBuffer(size);
        if(fs.readSync(file.fd,bytes,{length:size})!==size)throw new Error('个人立体资产读取不完整');
      } finally {fs.closeSync(file);}
      const modelId=/\/models\/([a-f0-9]{32})\//.exec(this.gaussianPath.replace(/\\/g,'/'));
      if(isView){
        const diagnostic=JSON.parse(fs.readTextSync(path)) as Record<string,Object>;
        if(!this.previewMode&&!this.arrivalTaken&&modelId){this.arrivalTaken=true;this.arrivalView=SelfTransferCameraSession.take(modelId[1]);}
        if(this.arrivalView)diagnostic['transferArrivalView']=this.arrivalView;
        diagnostic['portraitPreparation']=this.preparePortrait;
        diagnostic['portraitAttemptVersion']=PORTRAIT_ATTEMPT_VERSION;
        try{
          const fallbackPath=path.substring(0,path.lastIndexOf('/'))+'/portrait.fallback.json';
          if(fs.accessSync(fallbackPath)&&fs.statSync(fallbackPath).size<=4096){
            const fallback=JSON.parse(fs.readTextSync(fallbackPath)) as Record<string,Object>;
            if(fallback['assetHash']===diagnostic['assetSha256']&&fallback['attemptVersion']===PORTRAIT_ATTEMPT_VERSION)
              diagnostic['portraitFallback']=fallback;
          }
        }catch(_){}
          const source=this.portraitSources(String(diagnostic['assetSha256']));
          if(source)diagnostic['portraitSources']=source;
          diagnostic['portraitInputVersion']=this.portraitInputVersion(String(diagnostic['assetSha256']));
        diagnostic['portraitDiagnostic']=!!modelId&&AppStorage.get<string>('selfPortraitRenderDiagnostic')===modelId[1];
        if(!diagnostic['portraitDiagnostic']){
          const attemptPath=path.substring(0,path.lastIndexOf('/'))+'/portrait.attempt.json';
          try{if(fs.accessSync(attemptPath)){
            const attempt=JSON.parse(fs.readTextSync(attemptPath)) as Record<string,Object>;
            if(attempt['assetHash']===diagnostic['assetSha256']&&String(attempt['inputVersion']||'')===diagnostic['portraitInputVersion']&&attempt['attemptVersion']===PORTRAIT_ATTEMPT_VERSION)
              diagnostic['portraitPreparation']=false;
          }}catch(_){} // optional/cache corruption cannot hide a valid model
        }
        const encoder=new util.TextEncoder();
        bytes=encoder.encodeInto(JSON.stringify(diagnostic)).buffer as ArrayBuffer;
      }
      const response=new WebResourceResponse();
      response.setResponseData(bytes);
      response.setResponseMimeType(isView?'application/json':'application/octet-stream');
      response.setResponseCode(200);
      response.setReasonMessage('OK');
      response.setResponseHeader([{headerKey:'Access-Control-Allow-Origin',headerValue:'*'}]);
      console.info('SELF_PERSONAL_ASSET_SERVED '+(isView?'view ':'ply ')+bytes.byteLength);
      return response;
    } catch(error) {
      console.error('SELF_PERSONAL_ASSET_FAILED '+String(error));
      this.onFailure('个人立体面容暂时无法打开。');
      return null;
    }
  }

  build(){
    Web({src:this.previewMode?$rawfile('gs-preview.html'):$rawfile('gs-viewer.html'),controller:this.controller})
      .width('100%').height('100%')
      .onInterceptRequest((event:OnInterceptRequestEvent)=>this.intercept(event))
      .onPageEnd(()=>{this.pushLanguage();if(!this.previewMode)this.connected();})
      .onConsole((event:OnConsoleEvent)=>{
        const message=event.message.getMessage();
        if(this.previewMode&&message.startsWith('SELF_GS_VIEWER_READY'))this.onReady();
        if(message.startsWith('SELF_GS_VIEWER_ERROR'))this.onFailure(message.replace('SELF_GS_VIEWER_ERROR ',''));
        if(message.startsWith('SELF_GS_VIEWER_INTERACTION'))this.onInteraction();
        console.info('SELF_PERSONAL_VIEWER '+message);
        return false;
      })
  }
}
