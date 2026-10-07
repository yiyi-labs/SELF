import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from 'esbuild';

const editorSource=fs.readFileSync('entry/src/main/ets/pages/PersonalPortraitEditor.ets','utf8');
const demoSource=fs.readFileSync('entry/src/main/ets/domain/FreckleDemo.ets','utf8');
function methods(start,end){return editorSource.slice(editorSource.indexOf(start),editorSource.indexOf(end));}
const source=demoSource.replace(/^export /gm,'')+`\nclass Editor {
${methods('  private submit(', '  private capture(')}
${methods('  private responseChanged(', '  private careProduct(')}
${methods('  private bubbleLeft(', '  private directory(')}
${methods('  private clearSelection(', '  aboutToDisappear(')}
${methods('  private sendStory(', '  private acceptCloudIntroduction(')}
}\nglobalThis.Editor=Editor;`;
const code=transformSync(source,{loader:'ts'}).code;
function fixture(deviceType='phone',assetId='sample-lee'){
  let now=0,captures=0;const timers=[],commands=[],storyRequests=[];
  const context=vm.createContext({deviceInfo:{deviceType},setTimeout:(fn,delay)=>timers.push({fn,time:now+delay})});
  vm.runInContext(code,context);const editor=new context.Editor();
  Object.assign(editor,{assetId,revision:0,demoReplyToken:0,replyToken:0,bubble:true,selected:true,ready:true,waiting:false,
    language:'zh',choices:[],careWeek:0,carePreviewToken:0,replyLines:[],visibleReplyLines:0,freckleDemo:false,
    cloudEnabled:false,cloudConsentDecision:'denied',planner:{cancel(){}},selectionInputController:{stopEditing(){}},
    onInteraction(){},tr:value=>value,capture(){captures++;},command:(...args)=>commands.push(args),
    askStory:text=>storyRequests.push(text),enterExistingEdit(text){this.input=text;this.bubble=true;},
    viewportWidth:390,viewportHeight:844,anchorX:.5,anchorY:.5,conversationContentHeight:168});
  let responseText='';Object.defineProperty(editor,'responseText',{get:()=>responseText,set:value=>{responseText=value;editor.responseChanged();}});
  function advance(ms){const until=now+ms;while(true){timers.sort((a,b)=>a.time-b.time);if(!timers.length||timers[0].time>until)break;
    const timer=timers.shift();now=timer.time;timer.fn();}now=until;}
  return {editor,commands,advance,storyRequests,get captures(){return captures;}};
}

test('all phone models wait before the fixed answer, then use the existing blurry line reveal',()=>{
  for(const assetId of ['sample-lee','a'.repeat(32),'b'.repeat(32)]){
    const f=fixture('phone',assetId);f.editor.submit('这处雀斑让我无法见人了');
    assert.equal(f.editor.requestText,'这处雀斑让我无法见人了');assert.equal(f.editor.input,'');
    assert.equal(f.editor.responseText,'我陪你看看这些地方…');assert.equal(f.editor.waiting,true);
    f.advance(2399);assert.equal(f.editor.freckleDemo,false);
    f.advance(1);assert.equal(f.editor.freckleDemo,true);assert.equal(f.editor.waiting,false);
    assert.equal(f.editor.visibleReplyLines,0);assert.ok(f.editor.responseText.startsWith('✧ 听起来'));
    f.advance(35);assert.equal(f.editor.visibleReplyLines,1);assert.equal(f.editor.replyBloom,true);
    f.advance(105);assert.equal(f.editor.replyBloom,false);
    f.advance(1000);assert.equal(f.editor.visibleReplyLines,f.editor.replyLines.length);assert.equal(f.editor.replyBloom,false);
    assert.equal(f.editor.consentOffer,false);assert.equal(f.captures,0);assert.deepEqual(f.commands,[]);
  }
});
test('the selected-area composer routes the user’s own question through the same example',()=>{
  const f=fixture();f.editor.sendStory('这处雀斑让我无法见人了');f.advance(2400);
  assert.equal(f.editor.freckleDemo,true);assert.equal(f.editor.requestText,'这处雀斑让我无法见人了');
});
test('clearing, redrawing, changing model or hiding the bubble invalidates a delayed answer',()=>{
  for(const update of [e=>e.clearSelection(),e=>e.demoReplyToken++,e=>e.revision++,e=>e.assetId='other',e=>e.selected=false,e=>e.bubble=false,e=>e.waiting=false]){
    const f=fixture();f.editor.submit('这处雀斑让我无法见人了');update(f.editor);f.advance(4000);assert.equal(f.editor.freckleDemo,false);
  }
});
test('try buttons only select a style; care dismissal and no-selection/other-device paths remain valid',()=>{
  const f=fixture();f.editor.submit('不用推荐产品');assert.equal(f.editor.productsDismissed,true);
  f.editor.submit('这处雀斑让我无法见人了');f.advance(4000);assert.equal(f.editor.productsDismissed,true);
  f.editor.tryFreckleLook('warm');assert.equal(f.editor.demoLook,'warm');assert.ok(f.editor.demoNotice.includes('稍后开放'));
  for(const invalid of ['erase','rose',''])f.editor.tryFreckleLook(invalid);
  assert.equal(f.editor.demoLook,'warm');assert.deepEqual(f.commands,[]);
  f.editor.submit('推荐护理');assert.equal(f.editor.productsDismissed,false);
  const noSelection=fixture();noSelection.editor.selected=false;noSelection.editor.submit('雀斑');noSelection.advance(4000);
  assert.equal(noSelection.editor.freckleDemo,false);
  const other=fixture('tablet');other.editor.cloudEnabled=true;other.editor.submit('雀斑');assert.equal(other.captures,1);
});
test('phone anchors retain their original equations and content height grows within the available viewport',()=>{
  const f=fixture();
  for(const width of [360,390,430,840])for(const height of [640,844,932])for(const x of [.1,.5,.9])for(const y of [.15,.5,.7]){
    const e=f.editor;Object.assign(e,{viewportWidth:width,viewportHeight:height,anchorX:x,anchorY:y});
    const panelWidth=Math.min(330,width-36);
    const expectedLeft=width>=840?(x<.5?Math.min(width-panelWidth-24,Math.max(width*.66,x*width+100)):28):
      Math.max(18,Math.min(width-panelWidth-18,x*width-panelWidth/2));
    assert.equal(e.bubbleLeft(),expectedLeft);
    for(const count of [1,5,10]){
      e.replyLines=Array(count).fill('text');assert.equal(e.bubbleTop(),Math.max(58,Math.min(height-168-count*22,y*height-92)));
      const cap=Math.max(120,height-e.bubbleTop()-20);e.conversationContentHeight=100;assert.equal(e.conversationHeight(),100);
      e.conversationContentHeight=2000;assert.equal(e.conversationHeight(),cap);
    }
  }
  assert.ok(editorSource.includes(".width(Math.min(330,this.viewportWidth-36)).backgroundColor('#D91A2D47')"));
  assert.ok(editorSource.includes('!this.replyBloom&&this.replyLines.length>0&&this.visibleReplyLines>=this.replyLines.length'));
});

test('only the exact demo question, after trimming, bypasses the normal phone AI path',()=>{
  const exact=fixture();exact.editor.submit('  这处雀斑让我无法见人了  ');exact.advance(4000);
  assert.equal(exact.editor.freckleDemo,true);assert.equal(exact.captures,0);
  for(const question of ['想看看这里','自然一点','这处雀斑让我无法见人了。','为什么这处雀斑让我无法见人了','这处雀斑让我无法见人了，请帮帮我']){
    const normal=fixture();normal.editor.cloudEnabled=true;normal.editor.submit(question);normal.advance(4000);
    assert.equal(normal.captures,1);assert.equal(normal.editor.freckleDemo,false);assert.equal(normal.editor.requestText,question);
    const denied=fixture();denied.editor.submit(question);denied.advance(4000);
    assert.equal(denied.captures,0);assert.equal(denied.editor.freckleDemo,false);
    assert.equal(denied.editor.responseText,'云端对话已关闭。想再继续时，可以在设置里开启。');
    const undecided=fixture();undecided.editor.cloudConsentDecision='unknown';undecided.editor.submit(question);undecided.advance(4000);
    assert.equal(undecided.captures,0);assert.equal(undecided.editor.freckleDemo,false);
    assert.equal(undecided.editor.consentOffer,true);assert.equal(undecided.editor.consentIntent,'edit');
  }
});
test('other composer questions preserve the existing selection and text-only AI routes',()=>{
  const edit=fixture();edit.editor.cloudEnabled=true;edit.editor.sendStory('想看看这里');edit.advance(4000);
  assert.equal(edit.captures,1);assert.equal(edit.editor.freckleDemo,false);assert.deepEqual(edit.storyRequests,[]);
  const story=fixture();story.editor.cloudEnabled=true;story.editor.sendStory('自然一点');story.advance(4000);
  assert.deepEqual(story.storyRequests,['自然一点']);assert.equal(story.captures,0);assert.equal(story.editor.freckleDemo,false);
});
