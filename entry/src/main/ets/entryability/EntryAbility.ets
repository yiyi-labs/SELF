import { UIAbility } from '@kit.AbilityKit';
import { deviceInfo } from '@kit.BasicServicesKit';
import { window } from '@kit.ArkUI';
import { Want, AbilityConstant } from '@kit.AbilityKit';
import { ReconstructionLiveActivity } from '../services/ReconstructionLiveActivity';
import { DeepSeekRuntimeState } from '../services/DeepSeekRuntimeState';
import { runPortraitSourceDiagnostic } from '../services/PortraitSourceDiagnostic';
import native from 'libself_native.so';
import { LocalReconstructionService } from '../services/LocalReconstructionService';
export default class EntryAbility extends UIAbility {
  onCreate(want:Want):void{this.openWaiting(want);}
  onNewWant(want:Want,_launchParam:AbilityConstant.LaunchParam):void{this.openWaiting(want);}
  private openWaiting(want:Want):void{
    if(want.parameters?.portraitEvidenceAudit==='version')native.arCamera('{"op":"portraitEvidenceStatus"}')
      .then(result=>console.info('SELF_PORTRAIT_EVIDENCE_RUNTIME '+result.json)).catch(()=>{});
    // Explicit local engineering retry of saved inputs. The normal admission
    // check still prevents new analysis during capture or reconstruction.
    const prepareSources=want.parameters?.portraitPrepareSources;
    if(this.context.applicationInfo.debug&&typeof prepareSources==='string'&&/^[a-f0-9]{32}$/.test(prepareSources))
      LocalReconstructionService.shared().preparePortraitSourceReferences(this.context,prepareSources).catch(()=>{});
    const renderDiagnostic=want.parameters?.portraitRenderDiagnostic;
    if(typeof renderDiagnostic==='string')AppStorage.setOrCreate('selfPortraitRenderDiagnostic',/^[a-f0-9]{32}$/.test(renderDiagnostic)?renderDiagnostic:'');
    const diagnostic=want.parameters?.portraitSourceDiagnostic;
    if(typeof diagnostic==='string')runPortraitSourceDiagnostic(this.context,diagnostic).catch((error:Error)=>console.error('SELF_PORTRAIT_R1_FAILED '+error.message));
    if(want.parameters?.reconstructionWaiting===true)
      AppStorage.setOrCreate('selfReconstructionOpen',(AppStorage.get<number>('selfReconstructionOpen')||0)+1);
  }
  onForeground():void{AppStorage.setOrCreate('selfForeground',true);ReconstructionLiveActivity.shared().setForeground(true);DeepSeekRuntimeState.setForeground(true);}
  onBackground():void{AppStorage.setOrCreate('selfForeground',false);ReconstructionLiveActivity.shared().setForeground(false);DeepSeekRuntimeState.setForeground(false);}
  onDestroy():void{ReconstructionLiveActivity.shared().dispose();}
  onWindowStageCreate(stage: window.WindowStage): void {
    const main=stage.getMainWindowSync();
    if(deviceInfo.deviceType==='phone'||deviceInfo.deviceType==='tablet'){
      main.setPreferredOrientation(window.Orientation.AUTO_ROTATION_RESTRICTED).catch((e:Error)=>console.warn('SELF_ORIENTATION '+e.message));
      main.setWindowLayoutFullScreen(true).catch((e:Error)=>console.warn('SELF_IMMERSIVE '+e.message));
      main.setWindowSystemBarProperties({statusBarColor:'#00000000',navigationBarColor:'#00000000',statusBarContentColor:'#FFFFFF',navigationBarContentColor:'#FFFFFF'}).catch((e:Error)=>console.warn('SELF_SYSTEM_BARS '+e.message));
    }
    stage.loadContent('pages/SelfMirrorPage');
  }
}
