import { common, abilityAccessCtrl } from '@kit.AbilityKit';
import { display } from '@kit.ArkUI';
import native, { ARAnalysisFrame } from 'libself_native.so';
import { LocalFaceGuide } from './LocalFaceGuide';

interface ArOpenResult { ok:boolean; message:string; }
interface ArProbeResult { libraryLoaded:boolean; symbols:boolean; slamStatus?:number; slamSupported?:boolean; }
interface ArStatus { open:boolean; failed:boolean; error:string; surfaceWidth:number; surfaceHeight:number; imageWidth:number; imageHeight:number; framesDrawn:number; analysisFrames:number; trackingState:number; }

/**
 * AREngine-backed replacement for the CameraKit capture session: one rear WORLD AR
 * camera feeds the preview surface, the original local face pipeline (via the shared
 * LocalFaceGuide), the software-H264 recording path and the on-device reconstruction
 * feed. Keeps the exact interface CameraCaptureView already drives.
 */
export class ARCameraCaptureSession {
  private localGuide:LocalFaceGuide;
  private context:common.UIAbilityContext|undefined=undefined;
  private opened:boolean=false;
  private disposed:boolean=false;
  private opening:Promise<string>|undefined;
  private closing:Promise<void>|undefined;
  private displayRotation:number=0;
  private surfaceVpW:number=0;private surfaceVpH:number=0;
  private viewportVpW:number=0;private viewportVpH:number=0;
  private rawWidth:number=0;private rawHeight:number=0;private previewRotation:number=-1;
  private startedAt:number=0;private recording:boolean=false;private completed:boolean=false;
  onGeometry:(width:number,height:number,rotation:number,front:boolean,lensOrientation:number,displayRotation:number)=>void=()=>{};
  onPreview:()=>void=()=>{};
  onError:(message:string)=>void=()=>{};
  canRecord:boolean=true;
  faceDetection:boolean=false;
  constructor(guide:LocalFaceGuide){this.localGuide=guide;}
  private static instanceBusy:boolean=false;
  async open(context:common.UIAbilityContext,surfaceId:string,_front:boolean,_prepareRecording?:boolean):Promise<string>{
    if(ARCameraCaptureSession.instanceBusy)throw new Error('相机正在切换，请稍候');
    ARCameraCaptureSession.instanceBusy=true;
    this.opening=this.configure(context,surfaceId);
    try{return await this.opening;}
    finally{ARCameraCaptureSession.instanceBusy=false;}
  }
  private async configure(context:common.UIAbilityContext,surfaceId:string):Promise<string>{
    try{
      const permissions=await abilityAccessCtrl.createAtManager().requestPermissionsFromUser(context,['ohos.permission.CAMERA']);
      if(permissions.authResults.some((result:number)=>result!==0))throw new Error('尚未允许摄像头，可在系统设置中开启后重试');
      if(this.disposed)throw new Error('已关闭相机');
      this.context=context;
      const probe=JSON.parse((await native.arCamera('{"op":"probe"}')).json) as ArProbeResult;
      if(!probe.libraryLoaded||!probe.symbols||!probe.slamSupported)
        throw new Error('此设备不支持后置空间追踪（AR SLAM），无法进行端侧建模采集');
      // Analysis frames flow into the original guidance pipeline unchanged.
      await native.arCamera(JSON.stringify({op:'sink'}),(frame:ARAnalysisFrame)=>{
        this.localGuide.consumeBytes(frame.bytes,frame.width,frame.height,frame.rotation,frame.sourceJson);
      });
      this.displayRotation=display.getDefaultDisplaySync().rotation*90;
      const pixels=this.surfacePixels();
      const limits=this.viewportPixels();
      const opened=JSON.parse((await native.arCamera(JSON.stringify({op:'open',surfaceId,displayDegrees:this.displayRotation,
        width:pixels[0],height:pixels[1],maxWidth:limits[0],maxHeight:limits[1]}),context)).json) as ArOpenResult;
      if(!opened.ok)throw new Error(opened.message);
      this.opened=true;
      // Preview is live only when the GL loop has drawn AND the real camera image
      // size is known: reporting a 0x0 stream keeps the page stuck in the default
      // 16:9 layout, which in turn produced an absurd oversized preview surface.
      let ready:ArStatus|undefined=undefined;
      const deadline=Date.now()+10000;
      while(Date.now()<deadline){
        const status=JSON.parse((await native.arCamera('{"op":"status"}')).json) as ArStatus;
        if(status.framesDrawn>0&&status.imageWidth>0&&status.imageHeight>0){ready=status;break;}
        await new Promise<void>((resolve)=>setTimeout(resolve,120));
      }
      if(!ready)throw new Error('相机预览没有成功启动，请重新进入拍摄');
      if(ready.imageWidth>0&&ready.imageHeight>0){this.rawWidth=ready.imageWidth;this.rawHeight=ready.imageHeight;}
      this.reportGeometry(false);
      this.onPreview();
      console.info('SELF_AR_CAMERA_READY '+JSON.stringify({surfaceWidth:ready.surfaceWidth,surfaceHeight:ready.surfaceHeight,imageWidth:this.rawWidth,imageHeight:this.rawHeight,displayRotation:this.displayRotation,analysisRotation:this.analysisRotation()}));
      return '后置 WORLD AR · '+this.rawWidth+' × '+this.rawHeight;
    }catch(e){await this.dispose();throw new Error((e as Error).message||String(e));}
  }
  /** Rear sensor is landscape; the single software rotation matches the original CameraKit contract. */
  private analysisRotation():number{
    return ((this.displayRotation+90)%360+360)%360/90*90;
  }
  /** Real surface pixels = ArkUI vp x display density; consumed by SET_BUFFER_GEOMETRY. */
  private surfacePixels():number[] {
    if(!Number.isFinite(this.surfaceVpW)||!Number.isFinite(this.surfaceVpH)||this.surfaceVpW<=0||this.surfaceVpH<=0)return [0,0];
    const density=display.getDefaultDisplaySync().densityPixels;
    return [Math.round(this.surfaceVpW*density),Math.round(this.surfaceVpH*density)];
  }
  /** Visible viewport pixels; caps the cover-crop XComponent so buffers stay sane. */
  private viewportPixels():number[] {
    if(!Number.isFinite(this.viewportVpW)||!Number.isFinite(this.viewportVpH)||this.viewportVpW<=0||this.viewportVpH<=0)return [0,0];
    const density=display.getDefaultDisplaySync().densityPixels;
    return [Math.round(this.viewportVpW*density),Math.round(this.viewportVpH*density)];
  }
  /** The capture page forwards the XComponent area (vp) and the visible viewport cap. */
  onViewport(vpWidth:number,vpHeight:number,capWidth:number=0,capHeight:number=0):void{
    if(Number.isFinite(capWidth)&&capWidth>0)this.viewportVpW=capWidth;
    if(Number.isFinite(capHeight)&&capHeight>0)this.viewportVpH=capHeight;
    if(!Number.isFinite(vpWidth)||!Number.isFinite(vpHeight)||vpWidth<=0||vpHeight<=0)return;
    this.surfaceVpW=vpWidth;this.surfaceVpH=vpHeight;
    if(this.disposed||!this.opened)return;
    const pixels=this.surfacePixels();
    const limits=this.viewportPixels();
    native.arCamera(JSON.stringify({op:'surface',displayDegrees:this.displayRotation,width:pixels[0],height:pixels[1],
      maxWidth:limits[0],maxHeight:limits[1]})).then(()=>{},()=>{});
  }
  private reportGeometry(force:boolean):void{
    const rotation=this.analysisRotation();
    if(!force&&rotation===this.previewRotation)return;
    this.previewRotation=rotation;
    this.onGeometry(this.rawWidth,this.rawHeight,rotation,false,270,this.displayRotation);
    console.info('SELF_CAMERA_COORDINATES '+JSON.stringify({rawWidth:this.rawWidth,rawHeight:this.rawHeight,previewRotation:rotation,lensOrientation:270,displayRotation:this.displayRotation,front:false,mirrored:false,source:'ar-engine-rear-world'}));
  }
  updateRotation():void{
    if(this.disposed||!this.opened)return;
    try{
      const degrees=display.getDefaultDisplaySync().rotation*90;
      this.displayRotation=degrees;
      const pixels=this.surfacePixels();
      const limits=this.viewportPixels();
      native.arCamera(JSON.stringify({op:'surface',displayDegrees:degrees,width:pixels[0],height:pixels[1],
        maxWidth:limits[0],maxHeight:limits[1]})).then(()=>{},()=>{});
      this.reportGeometry(false);
    }catch(e){this.onError('相机方向更新失败：'+JSON.stringify(e));}
  }
  async start():Promise<void>{
    if(!this.opened||this.disposed||this.completed)throw new Error('请等候真实预览画面出现');
    if(!this.context)throw new Error('相机上下文丢失，请重新打开');
    await this.localGuide.startRecording(this.context.filesDir);
    this.recording=true;this.startedAt=Date.now();
  }
  async stop():Promise<string>{
    if(!this.recording)throw new Error('当前没有正在录制的视频');
    this.recording=false;
    const path=await this.localGuide.stopRecording();
    this.completed=true;return path;
  }
  dispose():Promise<void>{this.disposed=true;if(!this.closing)this.closing=this.finishClose();return this.closing;}
  private async finishClose():Promise<void>{try{await this.opening;}catch(_){}
    try{await native.arCamera('{"op":"close"}');}catch(_){}
    this.opened=false;}
}
