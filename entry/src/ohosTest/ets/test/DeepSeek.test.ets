import { describe,it,expect } from '@ohos/hypium';
import { abilityDelegatorRegistry } from '@kit.TestKit';
import { common } from '@kit.AbilityKit';
import { util } from '@kit.ArkTS';
import { fileIo as fs } from '@kit.CoreFileKit';
import { DeepSeekStreamParser,DeepSeekStreamAssembler } from '../../../main/ets/services/DeepSeekStreamParser';
import { DeepSeekRuntimeState } from '../../../main/ets/services/DeepSeekRuntimeState';
import { DeepSeekCredentialStore } from '../../../main/ets/services/DeepSeekCredentialStore';
import { DeepSeekError,DeepSeekRawResponse } from '../../../main/ets/services/DeepSeekTypes';
import { ResponseQuality } from '../../../main/ets/services/ResponseQuality';
import { CareCatalog } from '../../../main/ets/services/CareCatalog';
import { PlannerClient,CloudPlan,CloudSnapshot,DialogueTurn } from '../../../main/ets/services/PlannerClient';
import { StoryConversationClient,StoryRequest,StoryResponse,StoryTurn } from '../../../main/ets/services/StoryConversationClient';
import { SessionStore } from '../../../main/ets/domain/SessionStore';

interface StoryTurnInput{userText:string;reply:string;}

function context():common.UIAbilityContext{
 return abilityDelegatorRegistry.getAbilityDelegator().getAppContext() as common.UIAbilityContext;
}
function toolResponse(argsJson:string):DeepSeekRawResponse{
 return{model:'deepseek-flash',choices:[{index:0,
  message:{role:'assistant',content:null,tool_calls:[{id:'call_1',type:'function',function:{name:'propose_edit_plan',arguments:argsJson}}]},
  finish_reason:'tool_calls'}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}};
}
function textResponse(content:string):DeepSeekRawResponse{
 return{model:'deepseek-flash',choices:[{index:0,message:{role:'assistant',content},finish_reason:'stop'}]};
}
function pngFixture():ArrayBuffer{
 return new Uint8Array([137,80,78,71,13,10,26,10,0,0,0,13]).buffer as ArrayBuffer;
}
function goodExplainPlan():string{
 return'{"decision":"explain","shortMessage":"先把这一处轻轻清洁，再做好保湿，其他地方都不动。","operations":[],"explanationRefs":[],"question":""}';
}
function badRegionPlan():string{
 return'{"decision":"edit","shortMessage":"试试这里的颜色","operations":[{"operation":"set_digital_tint","regionId":"missing-region","presetId":"rose","intensityLevel":"light","layerId":"","productProfileId":""}],"explanationRefs":[],"question":""}';
}
function plannerSnapshot(client:PlannerClient,text:string):CloudSnapshot{
 return client.snapshot(new SessionStore(),text);
}
function storyRequest(text:string,turns:StoryTurnInput[]):StoryRequest{
 const mapped:StoryTurn[]=turns.map((t:StoryTurnInput):StoryTurn=>{return{userText:t.userText,reply:t.reply,productIds:[]};});
 return{schemaVersion:1,requestId:'story-test-'+Date.now(),sessionId:'session-test-0001',assetId:'a'.repeat(32),
  userText:text,responseLanguage:'zh',
  turns:mapped,dismissedProducts:false};
}

export default function deepSeekSuite(){
 // The test process can start while the device is locked (ability backgrounded);
 // a normal run would receive onForeground, so align the gate once here.
 DeepSeekRuntimeState.setForeground(true);
 describe('SELFNativeDeepSeek',()=>{
  it('sseParserHandlesWholeSplitAndMultipleEventsPerChunk',0,()=>{
   const parser=new DeepSeekStreamParser();const events:string[]=[];
   // Case A: one complete event in one chunk.
   parser.push(new util.TextEncoder('utf-8').encodeInto('data: {"a":1}\n\n').buffer as ArrayBuffer,(d)=>events.push(d),()=>{});
   // Case B: one JSON payload cut in half across chunks.
   parser.push(new util.TextEncoder('utf-8').encodeInto('data: {"choices":[{"delta":{"con').buffer as ArrayBuffer,(d)=>events.push(d),()=>{});
   parser.push(new util.TextEncoder('utf-8').encodeInto('tent":"你"}}]}\n\n').buffer as ArrayBuffer,(d)=>events.push(d),()=>{});
   // Case C: three events inside a single chunk.
   parser.push(new util.TextEncoder('utf-8').encodeInto('data: {"n":2}\n\ndata: {"n":3}\n\ndata: {"n":4}\n\n').buffer as ArrayBuffer,(d)=>events.push(d),()=>{});
   expect(events.length).assertEqual(5);
   expect(events[0]).assertEqual('{"a":1}');
   expect(events[1]).assertEqual('{"choices":[{"delta":{"content":"你"}}]}');
   expect(events[2]).assertEqual('{"n":2}');
   expect(events[3]).assertEqual('{"n":3}');
   expect(events[4]).assertEqual('{"n":4}');
  });
  it('sseParserHandlesBoundarySplitDoneKeepAliveAndUtf8Split',0,()=>{
   const parser=new DeepSeekStreamParser();const events:string[]=[];let done=0;
   // Case D: the blank-line boundary itself is split across chunks.
   parser.push(new util.TextEncoder('utf-8').encodeInto('data: {"b":1}\n').buffer as ArrayBuffer,(d)=>events.push(d),()=>{});
   expect(events.length).assertEqual(0);
   parser.push(new util.TextEncoder('utf-8').encodeInto('\ndata: {"b":2}\n\n').buffer as ArrayBuffer,(d)=>events.push(d),()=>{});
   expect(events.length).assertEqual(2);
   // Case F: keep-alive comment and empty events emit nothing and never crash.
   parser.push(new util.TextEncoder('utf-8').encodeInto(': keep-alive\n\n\n\n').buffer as ArrayBuffer,(d)=>events.push(d),()=>{});
   expect(events.length).assertEqual(2);
   // UTF-8 multibyte character cut between chunks must reassemble.
   const whole=new util.TextEncoder('utf-8').encodeInto('data: {"t":"中"}\n\n');
   const first=new Uint8Array(whole.subarray(0,12));const second=new Uint8Array(whole.subarray(12));
   parser.push(first.buffer as ArrayBuffer,(d)=>events.push(d),()=>{});
   parser.push(second.buffer as ArrayBuffer,(d)=>events.push(d),()=>{});
   expect(events.length).assertEqual(3);
   expect(events[2]).assertEqual('{"t":"中"}');
   // Case E: [DONE] signals completion exactly once.
   parser.push(new util.TextEncoder('utf-8').encodeInto('data: [DONE]\n\n').buffer as ArrayBuffer,(d)=>events.push(d),()=>{done++;});
   expect(done).assertEqual(1);
  });
  it('streamAssemblerRebuildsFragmentedToolArguments',0,()=>{
   const assembler=new DeepSeekStreamAssembler();
   assembler.push('{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call","type":"function","function":{"name":"propose_edit_plan","arguments":"{\\"deci"}}]}}]}');
   assembler.push('{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"sion\\":\\"explain\\"}"}}]}}]}');
   assembler.push('{"choices":[{"delta":{},"finish_reason":"tool_calls"}]}');
   const result=assembler.result();
   expect(result.toolCalls.length).assertEqual(1);
   expect(result.toolCalls[0].function.name).assertEqual('propose_edit_plan');
   expect(result.toolCalls[0].function.arguments).assertEqual('{"decision":"explain"}');
   expect(result.finishReason).assertEqual('tool_calls');
   const parsed=JSON.parse(result.toolCalls[0].function.arguments) as CloudPlan;
   expect(parsed.decision).assertEqual('explain');
  });
  it('responseQualityDetectsCjkDuplicatesOnly',0,()=>{
   expect(ResponseQuality.repeats('今天也要好好照顾自己。',['今天也要好好照顾自己'])).assertTrue();
   expect(ResponseQuality.repeats('今天也要好好照顾自己的皮肤状态',['今天也要好好照顾自己的皮肤'])).assertTrue();
   expect(ResponseQuality.repeats('先轻柔清洁，再做好保湿。',['今天也要好好照顾自己'])).assertFalse();
   expect(ResponseQuality.repeats('柔玫瑰和暖陶棕都可以先看看。',[])).assertFalse();
  });
  it('careCatalogKeepsEyeScopeAndDeclineGates',0,async()=>{
   expect(CareCatalog.careIntent('眼霜怎么用')).assertTrue();
   expect(CareCatalog.productsDeclined('不要推荐产品')).assertTrue();
   const eye=await CareCatalog.careOptions(context(),'眼周怎么护理',true,'zh','eye','');
   expect(eye.length>0).assertTrue();
   expect(eye.every((o)=>o.category==='eye')).assertTrue();
   const declined=await CareCatalog.careOptions(context(),'不要推荐产品',true,'zh','eye','');
   expect(declined.length).assertEqual(0);
  });
  it('credentialStoreRoundTripsWithoutPlaintextOnDisk',0,async()=>{
   const appContext=context();
   const existed=DeepSeekCredentialStore.exists(appContext);
   const original=existed?await DeepSeekCredentialStore.loadForRequest(appContext):'';
   try{
    await DeepSeekCredentialStore.save(appContext,'sk-test-roundtrip-0001');
    expect(DeepSeekCredentialStore.exists(appContext)).assertTrue();
    expect(DeepSeekCredentialStore.masked(appContext).includes('0001')).assertTrue();
    expect(DeepSeekCredentialStore.masked(appContext).includes('sk-test')).assertFalse();
    const restored=await DeepSeekCredentialStore.loadForRequest(appContext);
    expect(restored).assertEqual('sk-test-roundtrip-0001');
    let stored='';
    try{stored=fs.readTextSync(appContext.filesDir+'/deepseek-credential.json');}catch(_){}
    expect(stored.includes('sk-test-roundtrip')).assertFalse();
   }finally{
    await DeepSeekCredentialStore.delete(appContext);
    expect(DeepSeekCredentialStore.exists(appContext)).assertFalse();
    if(existed)await DeepSeekCredentialStore.save(appContext,original);
   }
  });
  it('plannerValidatorRejectsUntrustedToolArguments',0,async()=>{
   const appContext=context();const client=new PlannerClient(appContext);
   const snapshot=plannerSnapshot(client,'帮我看看这里的颜色');
   snapshot.annotatedRegionId='lip';
   snapshot.regions=[{regionId:'lip',description:'示例资产已确认的保守唇区',semantic:'confirmed-lips'}];
   const badRefs:CloudPlan={decision:'explain',shortMessage:'看看这份资料。',operations:[],explanationRefs:['not-a-product'],question:''};
   let rejected=false;try{await client.validate(appContext,badRefs,snapshot);}catch(_){rejected=true;}
   expect(rejected).assertTrue();
   const noOps:CloudPlan={decision:'edit',shortMessage:'试试颜色',operations:[],explanationRefs:[],question:''};
   rejected=false;try{await client.validate(appContext,noOps,snapshot);}catch(_){rejected=true;}
   expect(rejected).assertTrue();
   const badChoice:CloudPlan={decision:'clarify',shortMessage:'想先看哪一处？',operations:[],explanationRefs:[],question:'想先看哪里？',choices:['只看这里']};
   rejected=false;try{await client.validate(appContext,badChoice,snapshot);}catch(_){rejected=true;}
   expect(rejected).assertTrue();
  });
  it('plannerRepairLoopRecoversOnceAndNeverLoops',0,async()=>{
   const client=new PlannerClient(context());
   const snapshot=plannerSnapshot(client,'帮我看看这里的颜色，轻轻一点');
   snapshot.annotatedRegionId='lip';
   snapshot.regions=[{regionId:'lip',description:'示例资产已确认的保守唇区',semantic:'confirmed-lips'}];
   let calls=0;
   const reply=await client.proposeWith(snapshot,[pngFixture()],async()=>{calls++;return calls===1?toolResponse(badRegionPlan()):toolResponse(goodExplainPlan());});
   expect(calls).assertEqual(2);
   expect(reply.plan.decision).assertEqual('explain');
   expect(reply.modelEvidence.requestedModel.length>0).assertTrue();
   // A model that keeps failing is stopped after the single repair.
   let calls2=0;let stopped=false;
   try{await client.proposeWith(snapshot,[pngFixture()],async()=>{calls2++;return toolResponse(badRegionPlan());});}
   catch(e){stopped=e instanceof DeepSeekError&&e.category==='invalid_plan';}
   expect(calls2).assertEqual(2);
   expect(stopped).assertTrue();
  });
  it('plannerWithoutKeyIsRejectedBeforeAnyRequest',0,async()=>{
   const appContext=context();
   if(DeepSeekCredentialStore.exists(appContext)){console.info('SELF_TEST_KEY_PRESENT_SKIP');return;}
   const client=new PlannerClient(appContext);
   const snapshot=plannerSnapshot(client,'只想聊聊今天的心情');
   let rejected=false;
   try{await client.propose(snapshot,[pngFixture()]);}
   catch(e){rejected=e instanceof DeepSeekError&&e.category==='missing_key';}
   expect(rejected).assertTrue();
  });
  it('backgroundLifecycleDeniesAndCancelsWithoutRetry',0,async()=>{
   const client=new PlannerClient(context());
   const snapshot=plannerSnapshot(client,'帮我看看这里的颜色');
   let responderCalls=0;
   try{DeepSeekRuntimeState.setForeground(false);
    let denied=false;
    try{await client.proposeWith(snapshot,[pngFixture()],async()=>{responderCalls++;return toolResponse(goodExplainPlan());});}
    catch(e){denied=e instanceof DeepSeekError&&e.category==='background';}
    expect(denied).assertTrue();
    expect(responderCalls).assertEqual(0);
    // Back to foreground allows the next user action, but nothing is auto-sent.
    DeepSeekRuntimeState.setForeground(true);
    expect(DeepSeekRuntimeState.allowRequests).assertTrue();
   }finally{DeepSeekRuntimeState.setForeground(true);}
  });
  it('storyCannedClosingNeedsNoModelCall',0,async()=>{
   const client=new StoryConversationClient(context());
   let responderCalls=0;
   const reply:StoryResponse=await client.askWith(storyRequest('先到这里',[]),async()=>{responderCalls++;return textResponse('不应到达');});
   expect(responderCalls).assertEqual(0);
   expect(reply.kind).assertEqual('closing');
   expect(reply.message.length>0).assertTrue();
  });
  it('storyRepeatRepairOnceThenStructuredFailure',0,async()=>{
   const client=new StoryConversationClient(context());
   const repeated='今天也要好好照顾自己的皮肤。';
   let calls=0;let failed=false;
   try{await client.askWith(storyRequest('再说一句',[{userText:'上一句',reply:repeated}]),async()=>{calls++;return textResponse(repeated);});}
   catch(e){failed=e instanceof DeepSeekError&&e.category==='repeated_response';}
   expect(calls).assertEqual(2);
   expect(failed).assertTrue();
   // A repaired second attempt is accepted.
   let calls2=0;const reply=await client.askWith(storyRequest('再说一句',[{userText:'上一句',reply:repeated}]),
    async()=>{calls2++;return calls2===1?textResponse(repeated):textResponse('先轻柔清洁，再做好白天的防晒。');});
   expect(calls2).assertEqual(2);
   expect(reply.message).assertEqual('先轻柔清洁，再做好白天的防晒。');
   // Ungrounded claims of seeing the user are rejected.
   let ungrounded=false;
   try{await client.askWith(storyRequest('你觉得我皮肤怎么样',[]),async()=>textResponse('我观察到你的眼周有些干燥。'));}
   catch(e){ungrounded=e instanceof DeepSeekError&&e.category==='ungrounded_conversation';}
   expect(ungrounded).assertTrue();
  });
 });
}
