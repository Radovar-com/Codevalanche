import assert from 'node:assert/strict'
import test from 'node:test'
import {mountMotionRegression} from '../_helpers/codevalancheMotionRegression.mts'
import {CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB} from '../_helpers/codevalancheChromiumComponentBundle.mts'
import {getEnvironment} from '../../lib/config/environment.ts'
import {resolveCodevalancheComposerFastModeForModel,resolveCodevalancheComposerFastModeSubmissionForModel,resolveCodevalancheComposerSpeedValue} from '../../app/studio/_components/codevalancheComposerFastModeBinding.ts'

// 22 Dec 2026: the ∞ Persistent button of GPT-6.3 Astra, and every speed
// Codex declares for a model, both read from Codex. The rows are the ones Codex
// 0.177.3 declared on a ChatGPT account on 20 Dec 2026 (efforts and speeds only).
const FAST={value:'priority',name:'Fast',description:'2x speed, increased usage'}
const ULTRAFAST={value:'ultrafast',name:'Ultrafast',description:'The fastest available responses for latency-sensitive work.'}
const STEPS=['low','medium','high','xhigh','max','ultra']
// The model rows the engine makes of them: ai-connections models/native.rs, every_speed_codex_declares_reaches_the_model_row.
const row=(id:string,supportedReasoningEfforts:string[],tiers:object[])=>({id,supportedReasoningEfforts,defaultReasoningEffort:'medium',
  ...(tiers.length?{nativeFastMode:{parameterName:'serviceTierForTurn',parameterValue:'priority',description:FAST.description,tiers}}:{nativeFastMode:undefined})})
const ENTRIES=[row('gpt-6.3-astra',[...STEPS,'persistent'],[FAST]),row('gpt-6.2-sol',STEPS,[FAST,ULTRAFAST]),row('gpt-plain',STEPS.slice(0,4),[])]
const models=Object.fromEntries(ENTRIES.map(entry=>[entry.id,{
  id:`codex:${entry.id}`,label:entry.id,provider:'codex',source:'live-discovery',reasoningEfforts:entry.supportedReasoningEfforts,
  defaultReasoningEffort:entry.defaultReasoningEffort,nativeFastMode:entry.nativeFastMode,
  modelChoice:{connectionId:'c1',driverId:'codex',modelId:entry.id,harnessId:'codex'},
}]))
const writer={hasNativeParameterWriter:()=>true}

test('the speed a person picks is the value the turn sends, only while the model declares it',()=>{
  const sol=resolveCodevalancheComposerFastModeForModel(models['gpt-6.2-sol'],writer)
  assert.ok(sol.available)
  const chosen={bindingKey:sol.bindingKey,value:'ultrafast'}
  assert.equal(resolveCodevalancheComposerSpeedValue(sol,chosen),'ultrafast')
  const submission={bindingKey:sol.bindingKey,parameter:{name:'serviceTierForTurn',value:'ultrafast'}}
  assert.deepEqual(resolveCodevalancheComposerFastModeSubmissionForModel(models['gpt-6.2-sol'],submission,writer),{name:'serviceTierForTurn',value:'ultrafast'})
  assert.equal(resolveCodevalancheComposerFastModeSubmissionForModel(models['gpt-6.2-sol'],{...submission,parameter:{name:'serviceTierForTurn',value:'turbo'}},writer),null)
  const astra=resolveCodevalancheComposerFastModeForModel(models['gpt-6.3-astra'],writer)
  assert.ok(astra.available)
  assert.equal(resolveCodevalancheComposerSpeedValue(astra,chosen),null,'a choice never follows to another model')
  assert.equal(resolveCodevalancheComposerSpeedValue(astra,{bindingKey:astra.bindingKey,value:'ultrafast'}),null,'Astra 6.3 declares no Ultrafast')
  assert.equal(resolveCodevalancheComposerFastModeForModel(models['gpt-plain'],writer).available,false)
})

const stubs={
  'lib/localization/codevalancheStudioLocalization':CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  'lib/localization/codevalancheLocalizationRuntime':'exports.useCodevalancheTextDirection=()=>document.documentElement.dir||"ltr";exports.readCodevalancheTextDirection=()=>document.documentElement.dir||"ltr";',
}
const entry=`import React from 'react';import {createRoot} from 'react-dom/client';
import {CodevalancheStudioEffortPicker as Picker} from '@/app/studio/_components/CodevalancheStudioEffortPicker';
import {getChatModelAvailableIntelligence,toCodevalancheChatModelPolicyOption} from '@/app/studio/_components/codevalancheChatModelPolicy';
import {resolveCodevalancheComposerFastModeForModel} from '@/app/studio/_components/codevalancheComposerFastModeBinding';
const models=${JSON.stringify(models)};window.__sent=[];
function Probe(){const[id,setId]=React.useState('gpt-6.3-astra'),[level,setLevel]=React.useState('high'),[speed,setSpeed]=React.useState(null);
window.__model=next=>{setId(next);setSpeed(null)};const model=models[id],policy=toCodevalancheChatModelPolicyOption(model);
return <div data-studio-viewport style={{padding:'460px 40px 40px 300px'}}><div style={{position:'relative',display:'inline-block'}}><Picker levels={getChatModelAvailableIntelligence(policy)} selected={level} model={policy}
onSelect={next=>{window.__sent.push(['effort',next]);setLevel(next)}} fastMode={resolveCodevalancheComposerFastModeForModel(model,{hasNativeParameterWriter:()=>true})} fastModeEnabled={speed!==null} fastModeValue={speed}
onFastModeChange={(on,value)=>{const next=on?value??model.nativeFastMode.parameterValue:null;window.__sent.push(['speed',next]);setSpeed(next)}}/></div></div>}
createRoot(document.getElementById('root')).render(<Probe/>);window.__ready=true;`

test('Persistent is its own ∞ button beside the slider, and the speed is one bolt that opens a menu when there are several',async t=>{
  const {page}=await mountMotionRegression(t,{stubsByModule:stubs,entry})
  const shot=getEnvironment().CODEVALANCHE_SPEED_SHOTS
  const snap=async(name:string)=>{if(shot)await page.screenshot({path:`${shot}/${name}.png`})}
  const sent=()=>page.evaluate(()=>(window as any).__sent.splice(0))
  const trigger=page.getByTestId('codevalanche-effort-picker'),slider=page.getByRole('slider')
  const persistent=page.getByTestId('codevalanche-persistent-toggle'),options=page.getByTestId('codevalanche-speed-option')
  const pill=page.getByTestId('codevalanche-fast-mode-toggle'),usage=page.getByTestId('codevalanche-effort-picker-usage')
  await trigger.click()
  assert.equal(await slider.getAttribute('max'),'4','low, medium, high, xhigh, ultra: Persistent is not a step')
  assert.equal(await usage.count(),0)
  await persistent.click()
  assert.equal(await persistent.getAttribute('aria-checked'),'true')
  assert.match(await trigger.innerText(),/Persistent/u)
  assert.match(await usage.innerText(),/faster/iu)
  await snap('astra-persistent')
  await persistent.click()
  assert.deepEqual(await sent(),[['effort','persistent'],['effort','high']],'off goes back to the step it was on')
  await persistent.click(); await slider.press('End')
  assert.deepEqual(await sent(),[['effort','persistent'],['effort','ultra']],'moving the slider leaves Persistent')
  assert.match(await usage.innerText(),/faster/iu,'Ultra says it too')

  assert.equal(await pill.getAttribute('role'),'switch','one faster speed is a switch')
  assert.equal(await pill.getAttribute('data-fast'),'false')
  await pill.click()
  assert.deepEqual(await sent(),[['speed','priority']])
  assert.match(await usage.innerText(),/2x/u)
  await snap('astra-fast')

  await page.evaluate(()=>(window as any).__model('gpt-6.2-sol'))
  await page.waitForFunction(()=>document.querySelector('[data-testid="codevalanche-fast-mode-toggle"]')?.getAttribute('aria-haspopup')==='menu')
  assert.equal(await persistent.count(),0,'a model that does not declare Persistent does not show it')
  assert.equal(await options.count(),0,'the speeds are not listed in the panel')
  assert.equal(await pill.innerText(),'','the bolt is an icon alone')
  assert.equal(await pill.getAttribute('aria-label'),'Speed · Standard')
  assert.equal(await pill.getAttribute('title'),'Speed · Standard')
  await pill.click()
  assert.deepEqual(await options.evaluateAll(rows=>rows.map(r=>[r.getAttribute('data-speed'),r.getAttribute('aria-checked')])),[['','true'],['priority','false'],['ultrafast','false']])
  await options.nth(2).click()
  assert.deepEqual(await sent(),[['speed','ultrafast']])
  assert.match(await trigger.innerText(),/Ultrafast/u)
  await options.first().waitFor({state:'detached'})
  assert.equal(await page.getByTestId('codevalanche-effort-picker-panel').count(),1,'choosing a speed closes its menu, not the panel')
  assert.equal(await pill.getAttribute('data-fast'),'true')
  assert.equal(await pill.getAttribute('aria-label'),'Speed · Ultrafast')
  await snap('sol-ultrafast')
  await pill.click(); await options.nth(1).click(); await options.first().waitFor({state:'detached'})
  await pill.click(); await options.nth(0).click(); await options.first().waitFor({state:'detached'})
  assert.deepEqual(await sent(),[['speed','priority'],['speed',null]])

  await page.evaluate(()=>(window as any).__model('gpt-plain'))
  await page.waitForFunction(()=>!document.querySelector('[data-testid="codevalanche-fast-mode-toggle"]'))
  assert.equal(await pill.count()+await persistent.count()+await options.count(),0)
})

test('the bolt works from the keyboard, right to left and in a narrow window',async t=>{
  const {page}=await mountMotionRegression(t,{stubsByModule:stubs,entry},{direction:'rtl',viewport:{width:700,height:640}})
  const sent=()=>page.evaluate(()=>(window as any).__sent.splice(0))
  const focused=()=>page.evaluate(()=>document.activeElement?.getAttribute('data-testid')??null)
  const panel=page.getByTestId('codevalanche-effort-picker-panel'),bolt=page.getByTestId('codevalanche-fast-mode-toggle'),menu=page.getByRole('menu')
  await page.evaluate(()=>(window as any).__model('gpt-6.2-sol'))
  await page.getByTestId('codevalanche-effort-picker').press('Enter')
  await panel.waitFor()
  assert.equal(await focused(),'codevalanche-fast-mode-toggle','the bolt is the first stop in the panel')
  await page.keyboard.press('Enter');await menu.waitFor()
  assert.equal(await menu.getByRole('menuitemradio').count(),3)
  await menu.getByRole('menuitemradio',{checked:true}).click();await menu.waitFor({state:'detached'})
  assert.deepEqual(await sent(),[],'choosing the speed already on changes nothing')
  await bolt.press('Enter');await menu.waitFor()
  await page.keyboard.press('Escape');await menu.waitFor({state:'detached'})
  assert.equal(await panel.count(),1,'the first Escape closes the menu alone')
  assert.equal(await focused(),'codevalanche-fast-mode-toggle')
  await page.keyboard.press('Enter');await menu.waitFor()
  await page.keyboard.press('End');
  await page.waitForFunction(()=>document.activeElement?.getAttribute('data-speed')==='ultrafast');await page.keyboard.press('Enter');await menu.waitFor({state:'detached'})
  assert.deepEqual(await sent(),[['speed','ultrafast']])
  assert.equal(await focused(),'codevalanche-fast-mode-toggle','focus comes back to the bolt')

  const box=(await panel.boundingBox())!,at=(await bolt.boundingBox())!
  assert.ok(at.x-box.x<box.width/4&&at.x>=box.x,'right to left the bolt sits in the left corner')
  await page.setViewportSize({width:360,height:640})
  await bolt.click();await menu.waitFor()
  const open=(await menu.boundingBox())!
  assert.ok(open.x>=0&&open.x+open.width<=360,`the menu stays in a narrow window: ${JSON.stringify(open)}`)
  await page.keyboard.press('Escape');await menu.waitFor({state:'detached'})
  await page.keyboard.press('Escape');await panel.waitFor({state:'detached'})
})

test('the speed picked from the bolt, or by /fast, is what the next message sends, and it is remembered for its model',async t=>{
  const {page}=await mountMotionRegression(t,{stubsByModule:{...stubs,
    'app/studio/_components/CodevalancheConversationTransfer':'exports.downloadConversationTransfer=()=>{};',
    'app/studio/_components/codevalancheStudioUiCommandAdapters':'exports.createCodevalancheStudioUiCommandOnce=()=>()=>{};exports.isCodevalancheStudioUiCommandAdapterTarget=()=>false;',
    'app/studio/_components/codevalancheStudioUiCommandDecisions':'exports.resolveCodevalancheStudioUiCommandLimit=()=>null;',
  },entry:`import React from 'react';import {createRoot} from 'react-dom/client';
import {CodevalancheStudioEffortPicker as Picker} from '@/app/studio/_components/CodevalancheStudioEffortPicker';
import {useCodevalancheStudioHarnessUiCommands} from '@/app/studio/_components/useCodevalancheStudioHarnessUiCommands';
import {getChatModelAvailableIntelligence,toCodevalancheChatModelPolicyOption} from '@/app/studio/_components/codevalancheChatModelPolicy';
import {resolveCodevalancheComposerFastModeForModel,resolveCodevalancheComposerFastModeSubmissionForModel,resolveCodevalancheComposerSpeedValue} from '@/app/studio/_components/codevalancheComposerFastModeBinding';
const models=${JSON.stringify(models)},writer={hasNativeParameterWriter:()=>true};
function Probe(){const[id,setId]=React.useState('gpt-6.2-sol'),[selection,setSelection]=React.useState(null),form=React.useRef(null),binding=React.useRef('b');
const model=models[id],policy=toCodevalancheChatModelPolicyOption(model),fast=resolveCodevalancheComposerFastModeForModel(model,writer),value=resolveCodevalancheComposerSpeedValue(fast,selection);
const {invokeHarnessUiCommand}=useCodevalancheStudioHarnessUiCommands({input:{selectedWorkspace:{id:'w'},conversationId:'c',chatModelsStatus:'live'},composerFormRef:form,currentCommandBindingRef:binding,commandBinding:'b',visibleConversationTurns:[],studioTranslator:null,
  fastModeAvailability:fast,fastModeBindingKey:fast.bindingKey,fastModeEnabled:value!==null,selectedChatModelEffortLevels:[]});
window.__model=setId;window.__fast=args=>invokeHarnessUiCommand('fast',args);
window.__turn=()=>value===null?null:resolveCodevalancheComposerFastModeSubmissionForModel(model,{bindingKey:fast.bindingKey,parameter:{name:fast.capability.parameterName,value}},writer);
return <form ref={form} style={{padding:'460px 40px 40px 300px'}}><Picker levels={getChatModelAvailableIntelligence(policy)} selected="high" model={policy} onSelect={()=>{}} fastMode={fast} fastModeEnabled={value!==null} fastModeValue={value}
onFastModeChange={(on,next)=>setSelection(on?{bindingKey:fast.bindingKey,value:next??fast.capability.parameterValue}:null)}/></form>}
createRoot(document.getElementById('root')).render(<Probe/>);window.__ready=true;`})
  const turn=()=>page.evaluate(()=>(window as any).__turn())
  const painted=()=>page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))))
  const model=async(id:string)=>{await page.evaluate(next=>(window as any).__model(next),id);await painted()}
  const command=async(args:string)=>{const done=await page.evaluate(value=>(window as any).__fast(value),args);await painted();return done}
  assert.equal(await turn(),null)
  await page.getByTestId('codevalanche-effort-picker').click()
  await page.getByTestId('codevalanche-fast-mode-toggle').click()
  await page.locator('[data-speed="ultrafast"]').click()
  assert.deepEqual(await turn(),{name:'serviceTierForTurn',value:'ultrafast'})
  await model('gpt-6.3-astra')
  assert.equal(await turn(),null,'it never follows to another model')
  await model('gpt-6.2-sol')
  assert.deepEqual(await turn(),{name:'serviceTierForTurn',value:'ultrafast'},'it is still there on the model it was chosen for')
  await page.keyboard.press('Escape')

  assert.equal(await command('off'),true)
  assert.equal(await turn(),null)
  assert.equal(await command('on'),true)
  assert.deepEqual(await turn(),{name:'serviceTierForTurn',value:'priority'},'/fast is Fast on a model with several speeds')
  assert.equal(await command('on'),true)
  assert.deepEqual(await turn(),{name:'serviceTierForTurn',value:'priority'},'/fast on twice stays on')
  assert.equal(await command(''),true)
  assert.equal(await turn(),null)
  await model('gpt-6.3-astra')
  assert.equal(await command(''),true)
  assert.deepEqual(await turn(),{name:'serviceTierForTurn',value:'priority'},'and on a model with one')
})

test("the shared range track is not drawn across the slider's own rail",async t=>{
  const {page}=await mountMotionRegression(t,{stubsByModule:stubs,entry})
  // The stream inside the rail moves; two pictures can only be compared with it held still.
  await page.emulateMedia({reducedMotion:'reduce'})
  await page.getByTestId('codevalanche-effort-picker').click()
  const slider=page.getByRole('slider'),box=await slider.boundingBox()
  assert.ok(box)
  const drawn=()=>page.screenshot({clip:box,animations:'disabled'})
  const shown=await drawn()
  await page.addStyleTag({content:'.codevalanche-effort-thumb::-webkit-slider-runnable-track{background:transparent!important}'})
  assert.ok(shown.equals(await drawn()),'hiding the native track changes nothing, so it was not painted')
})
