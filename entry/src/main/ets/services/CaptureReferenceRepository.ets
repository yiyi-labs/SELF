import native from 'libself_native.so';

export interface GuideTicket { readonly serial:number; readonly generation:number; readonly createdAt:number; readonly sourceJson:string; readonly captureId:string; }
interface GuideSource { captureId:string; frameKey:string; imageTimestampNs:string; }
interface GuideTransform { inputWidth:number; inputHeight:number; outputWidth:number; outputHeight:number; rotationCW:number; mirrorX:boolean; mirrorY:boolean; undistorted:boolean; }
interface GuideEvidence { schemaVersion:number; kind:string; ticket:number; source:GuideSource; rawToDetector:GuideTransform; observation:Object; derivedAtMs:number; }
interface GuideRequest { op:string; evidence:GuideEvidence; }

/** A ticket owns immutable JSON values copied BEFORE any asynchronous analysis.
 * UI tracking is deliberately outside this repository. No pixels, currentClip,
 * camera getters, hashes or file IO enter this queue. */
export class CaptureReferenceRepository {
  private generation:number=0;
  private serial:number=0;
  private captureId:string='';
  private retiredCaptures:Set<string>=new Set();
  private closed:boolean=false;
  private completed:Map<string,number>=new Map();
  private queue:GuideRequest[]=[];
  private draining:boolean=false;
  dropped:number=0;
  rejected:number=0;
  highWater:number=0;
  private write:(request:GuideRequest)=>Promise<void>;
  constructor(write?:(request:GuideRequest)=>Promise<void>){
    this.write=write??(async(request:GuideRequest):Promise<void>=>{await native.arCamera(JSON.stringify(request));});
  }
  bind(sourceJson:string|undefined):GuideTicket|undefined {
    if(this.closed||!sourceJson)return undefined;
    try{
      const source=JSON.parse(sourceJson) as GuideSource;
      if(!source.captureId||!source.frameKey||!/^\d+$/.test(source.imageTimestampNs))return undefined;
      if(this.retiredCaptures.has(source.captureId)){this.rejected++;return undefined;}
      if(source.captureId!==this.captureId){if(this.captureId)this.retiredCaptures.add(this.captureId);this.captureId=source.captureId;this.generation++;this.completed.clear();this.dropped+=this.queue.length;this.queue=[];}
      return {serial:++this.serial,generation:this.generation,createdAt:Date.now(),sourceJson,captureId:source.captureId};
    }catch(_){this.rejected++;return undefined;}
  }
  record(ticket:GuideTicket|undefined,kind:string,observation:Object,inputWidth:number,inputHeight:number,
    outputWidth:number,outputHeight:number,rotationCW:number):void {
    if(!ticket)return;
    if(this.closed||ticket.generation!==this.generation||ticket.captureId!==this.captureId||
      Date.now()-ticket.createdAt>5000||ticket.serial<=(this.completed.get(kind)??0)){this.rejected++;return;}
    this.completed.set(kind,ticket.serial);
    if(this.queue.length>=128){this.dropped++;return;}
    try{
      // Serialize now: the live UI subsequently mutates detector faces/yaw.
      const evidence:GuideEvidence={schemaVersion:1,kind,ticket:ticket.serial,
        source:JSON.parse(ticket.sourceJson) as GuideSource,
        rawToDetector:{inputWidth,inputHeight,outputWidth,outputHeight,rotationCW,mirrorX:false,mirrorY:false,undistorted:false},
        observation:JSON.parse(JSON.stringify(observation)) as Object,derivedAtMs:Date.now()};
      this.queue.push({op:'portraitGuide',evidence});this.highWater=Math.max(this.highWater,this.queue.length);
      this.drain();
    }catch(_){this.rejected++;}
  }
  cancel():void {this.closed=true;this.generation++;this.dropped+=this.queue.length;this.queue=[];
    console.info('SELF_PORTRAIT_GUIDE_QUEUE '+JSON.stringify({capacity:128,highWater:this.highWater,dropped:this.dropped,rejected:this.rejected}));}
  private async drain():Promise<void>{
    if(this.draining)return;
    this.draining=true;
    try{while(this.queue.length){const request=this.queue.shift();if(request){try{await this.write(request);}catch(_){this.dropped++;}}}}
    finally{this.draining=false;}
  }
}
