import { fileIo as fs } from '@kit.CoreFileKit';
import { webview } from '@kit.ArkWeb';
import native from 'libself_native.so';
import { common } from '@kit.AbilityKit';
import { RendererBridge, Envelope, MessagePayload, GsViewSnapshot, GsFaceBox, GsFacePoint } from '../bridge/RendererBridge';

export interface GsSelection {regionId:string;count:number;total:number;x:number;y:number;}
export interface GsCapture {width:number;height:number;images:number;view?:GsViewSnapshot;}
interface DetectFacePoint {x:number;y:number;}
interface DetectFaceBox {x:number;y:number;width:number;height:number;confidence?:number;landmarks?:DetectFacePoint[];}
interface DetectFrameResult {faces?:DetectFaceBox[];rawFaces?:number;peakScore?:number;processingMs?:number;}
interface PendingDetect {snapshotId:string;width:number;height:number;
  focusRunId:string;transferId:string;cameraKey:string;layoutId:string;}
interface ProfileSidecar {schemaVersion:number;savedAt:number;assetId:string;
  focusRunId:string;viewer:string;portraitView:Record<string,Object>;}

/** App-private 3DGS bytes served only to the bundled, offline viewer. */
@Component
export struct GaussianPortraitSurface {
  @Prop gaussianPath:string='';
  @Prop viewPath:string='';
  @Prop previewMode:boolean=false;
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
  private pendingDetect:PendingDetect|undefined=undefined;
  private detectBusy:boolean=false;
  private static fnv1a32(bytes:Uint8Array):number{
    let h:number=0x811c9dc5|0;
    for(let i=0;i<bytes.length;i++){h=(h^bytes[i])|0;h=Math.imul(h,0x01000193)|0;}
    return h>>>0;
  }
  private snapshotDumpCount:number=0;
  aboutToDisappear():void{this.bridge.dispose();this.clean=undefined;this.selection=undefined;this.capture=undefined;this.pendingDetect=undefined;}

  private commandChanged():void {
    if(!this.bridge.ready||!this.editCommand||this.editCommand===this.lastCommand)return;
    try{this.bridge.send('GS_COMMAND',JSON.parse(this.editCommand) as MessagePayload);this.lastCommand=this.editCommand;}
    catch(error){this.onFailure('这次操作暂时无法继续：'+String(error));}
  }
  private pushLanguage():void{
    try{this.controller.runJavaScript('window.selfViewerLanguage&&selfViewerLanguage('+JSON.stringify(this.language)+')');}catch(_){}
  }
  private languageChanged():void{this.pushLanguage();}
  /** Viewer asked for a face detection on a rendered snapshot: run the SAME
   *  device-local detector the capture pipeline uses (no new camera, no AR
   *  session, pixels never leave the device). */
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
    try{
      // One-time diagnostic dump of the first two snapshots (raw RGBA, device
      // files only): lets on-device investigations verify what the detector
      // actually saw without any image leaving the device.
      if(this.snapshotDumpCount<2){
        this.snapshotDumpCount++;
        try{
          const hostContext=this.getUIContext().getHostContext() as common.UIAbilityContext;
          const dump=fs.openSync(hostContext.filesDir+'/snapshot-debug-'+pending.snapshotId+'.rgba',
            fs.OpenMode.READ_WRITE|fs.OpenMode.CREATE|fs.OpenMode.TRUNC);
          try{fs.writeSync(dump.fd,bytes);}finally{fs.closeSync(dump);}
          console.info('SELF_GS_SNAPSHOT_DUMP '+pending.snapshotId+' '+pending.width+'x'+pending.height+' '+bytes.byteLength);
        }catch(error){console.warn('SELF_GS_SNAPSHOT_DUMP_FAILED '+String(error));}
      }
      const request=JSON.stringify({op:'frame',width:pending.width,height:pending.height,
        timestamp:Date.now(),record:false,detect:true,minScore:45});
      const result=JSON.parse((await native.camera(request,bytes)).json) as DetectFrameResult;
      const faces:GsFaceBox[]=[];
      for(const face of result.faces??[]){
        const landmarks:GsFacePoint[]=[];
        for(const point of face.landmarks??[])landmarks.push({x:Number(point.x),y:Number(point.y)});
        faces.push({x:Number(face.x),y:Number(face.y),width:Number(face.width),height:Number(face.height),
          confidence:Number(face.confidence??0),landmarks});
      }
      console.info('SELF_GS_SNAPSHOT_DETECT '+JSON.stringify({snapshotId:pending.snapshotId,
        faces:faces.length,rawFaces:result.rawFaces??0,ms:Math.round(result.processingMs??0)}));
      // Identity + FNV-1a echo: the viewer can prove the bytes it sent are the
      // bytes this detection ran on (bridge integrity per shot).
      this.bridge.send('DETECT_RESULT',{snapshotId:pending.snapshotId,
        focusRunId:pending.focusRunId,transferId:pending.transferId,
        faces,peakScore:result.peakScore??0,rawFaces:result.rawFaces??0,
        minScoreUsed:45,layoutId:pending.layoutId||'yunet-5:v1',
        fnv:GaussianPortraitSurface.fnv1a32(new Uint8Array(bytes))});
    }catch(error){
      console.error('SELF_GS_SNAPSHOT_DETECT_FAILED '+String(error));
      try{this.bridge.send('DETECT_RESULT',{snapshotId:pending.snapshotId,
        focusRunId:pending.focusRunId,transferId:pending.transferId,faces:[]});}catch(_){}
    }finally{
      this.detectBusy=false;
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
    let bytes=0;
    for(let i=0;i<text.length;i++){
      const code=text.charCodeAt(i);
      bytes+=code<0x80?1:code<0x800?2:code<0xd800||code>=0xe000?3:1;
    }
    return bytes;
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
    const match=/\/models\/([a-f0-9]{32})\//.exec(this.gaussianPath.replace(/\\/g,'/'));
    if(!match){this.onFailure('个人模型路径不正确');return;}
    this.bridge.assetId=match[1];this.bridge.assetVersion=match[1];
    this.lastCommand='';
    this.bridge.onMessage=(message:Envelope)=>{
      if(message.type==='READY'){this.onReady();this.commandChanged();}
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
        const portraitView=message.payload.portraitView as Record<string,Object>|undefined;
        if(portraitView&&portraitView['verified']===true){
          this.persistPortraitProfile(portraitView,String(message.payload.focusRunId||''));
        }else{
          console.warn('SELF_GS_PROFILE_REJECTED unverified');
        }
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
    this.bridge.onBytes=(kind:string,bytes:ArrayBuffer)=>{
      if(kind==='gs-snapshot'){
        if(this.pendingDetect)this.runPendingDetect(bytes);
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
