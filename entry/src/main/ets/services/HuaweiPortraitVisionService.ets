import { faceDetector } from '@kit.CoreVisionKit';
import { image } from '@kit.ImageKit';

export interface PortraitFacePoint { x:number; y:number; }
export interface PortraitNativeFace {
  probability:number; left:number; top:number; width:number; height:number;
  yaw:number|null; pitch:number|null; roll:number|null; block:number|null;
  points:PortraitFacePoint[];
}
/** Static, post-capture analysis only. Never called by the capture loop.
 * A cancelled generation retains its PixelMap until detect actually returns.
 * Callers own input leases; this service owns the CoreVision batch lifetime. */
export class HuaweiPortraitVisionService {
  private static nativeBusy:boolean=false;
  private static owner:HuaweiPortraitVisionService|undefined=undefined;
  private ready:boolean=false;
  private busy:boolean=false;
  private generation:number=0;
  private calls:number=0;
  private startedAt:number=0;
  get initialized():boolean{return this.ready;}
  private isIdle:()=>boolean;
  private mayRelease:()=>boolean;
  constructor(isIdle:()=>boolean,mayRelease:()=>boolean=isIdle) {this.isIdle=isIdle;this.mayRelease=mayRelease;}
  invalidate():void{this.generation++;}
  async begin():Promise<boolean>{
    if(this.busy||HuaweiPortraitVisionService.nativeBusy||(HuaweiPortraitVisionService.owner!==undefined&&HuaweiPortraitVisionService.owner!==this)||!this.isIdle()||!canIUse('SystemCapability.AI.Face.Detector'))return false;
    this.calls=0;this.startedAt=Date.now();
    this.busy=true;HuaweiPortraitVisionService.nativeBusy=true;HuaweiPortraitVisionService.owner=this;
    try{this.ready=await faceDetector.init({faceBlock:true});return this.ready&&this.isIdle();}
    finally{this.busy=false;HuaweiPortraitVisionService.nativeBusy=false;if(!this.ready)HuaweiPortraitVisionService.owner=undefined;}
  }
  async detect(pixel:image.PixelMap):Promise<PortraitNativeFace[]|null>{
    if(!this.ready||this.busy||HuaweiPortraitVisionService.nativeBusy||!this.isIdle()||this.calls>=16||Date.now()-this.startedAt>=8000)return null;
    const generation=this.generation;
    this.busy=true;HuaweiPortraitVisionService.nativeBusy=true;this.calls++;
    try{
      const faces=await faceDetector.detect({pixelMap:pixel});
      if(generation!==this.generation||!this.isIdle())return null;
      return faces.map((face:faceDetector.Face):PortraitNativeFace=>({
        probability:face.probability,left:face.rect.left,top:face.rect.top,
        width:face.rect.width,height:face.rect.height,
        yaw:Number.isFinite(face.pose?.yaw)?face.pose.yaw:null,
        pitch:Number.isFinite(face.pose?.pitch)?face.pose.pitch:null,
        roll:Number.isFinite(face.pose?.roll)?face.pose.roll:null,
        block:face.block===undefined?null:face.block,
        points:face.points.map((point:faceDetector.FacePoint):PortraitFacePoint=>({x:point.x,y:point.y}))
      }));
    }finally{this.busy=false;HuaweiPortraitVisionService.nativeBusy=false;}
  }
  async end():Promise<void>{
    if(this.busy)throw new Error('VISION_IN_FLIGHT');
    if(this.ready){
      this.ready=false;
      // The original live guide uses this process-wide vendor service too.
      // Once capture takes priority, it owns init/release; a late optional
      // analysis must never release the detector underneath that guide.
      try{if(this.mayRelease())await faceDetector.release();}
      finally{if(HuaweiPortraitVisionService.owner===this)HuaweiPortraitVisionService.owner=undefined;}
    }
  }
}
