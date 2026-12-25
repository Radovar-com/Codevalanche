import assert from 'node:assert/strict'
import test from 'node:test'
import {mountMotionRegression} from '../_helpers/codevalancheMotionRegression.mts'
import {CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB} from '../_helpers/codevalancheChromiumComponentBundle.mts'
import {getEnvironment} from '../../lib/config/environment.ts'
import {readCodevalancheDesktopCodexModelListPage} from '../../lib/desktop/codevalancheDesktopCodexCliAppServerContract.ts'
import {resolveCodevalancheComposerFastModeForModel,resolveCodevalancheComposerFastModeSubmissionForModel,resolveCodevalancheComposerSpeedValue} from '../../app/studio/_components/codevalancheComposerFastModeBinding.ts'

// 22 Dec 2026: the ∞ Persistent button of GPT-6.3 Astra, and every speed
// Codex declares for a model, both read from Codex. The rows are the ones Codex
// 0.177.3 declared on a ChatGPT account on 20 Dec 2026 (efforts and speeds only).
const effort=(reasoningEffort:string)=>({reasoningEffort,description:'x'})
const FAST={id:'priority',name:'Fast',description:'2x speed, increased usage'}
const ULTRAFAST={id:'ultrafast',name:'Ultrafast',description:'The fastest available responses for latency-sensitive work.'}
const row=(id:string,efforts:string[],serviceTiers:object[],additionalSpeedTiers:string[])=>({id,model:id,displayName:id,hidden:false,isDefault:false,description:'',defaultReasoningEffort:'medium',supportedReasoningEfforts:efforts.map(effort),serviceTiers,additionalSpeedTiers})
const STEPS=['low','medium','high','xhigh','max','ultra']
const LIST={data:[
  row('gpt-6.3-astra',[...STEPS,'persistent'],[FAST],['fast']),
  row('gpt-6.2-sol',STEPS,[FAST,ULTRAFAST],['fast','ultrafast']),
  row('gpt-plain',STEPS.slice(0,4),[],[]),
],nextCursor:null}
const models=Object.fromEntries(readCodevalancheDesktopCodexModelListPage(LIST).entries.map(entry=>[entry.id,{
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

test('Persistent is its own ∞ button beside the slider, and several speeds are a list',async t=>{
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

  assert.equal(await options.count(),0,'one faster speed stays a switch, as in the ChatGPT app')
  await pill.click()
  assert.deepEqual(await sent(),[['speed','priority']])
  assert.match(await usage.innerText(),/2x/u)
  await snap('astra-fast')

  await page.evaluate(()=>(window as any).__model('gpt-6.2-sol'))
  await options.first().waitFor()
  assert.equal(await persistent.count(),0,'a model that does not declare Persistent does not show it')
  assert.equal(await pill.count(),0)
  assert.deepEqual(await options.evaluateAll(rows=>rows.map(r=>[r.getAttribute('data-speed'),r.getAttribute('aria-checked')])),[['','true'],['priority','false'],['ultrafast','false']])
  await options.nth(2).click()
  assert.deepEqual(await sent(),[['speed','ultrafast']])
  assert.match(await trigger.innerText(),/Ultrafast/u)
  await snap('sol-ultrafast')
  await options.nth(1).click(); await options.nth(0).click()
  assert.deepEqual(await sent(),[['speed','priority'],['speed',null]])

  await page.evaluate(()=>(window as any).__model('gpt-plain'))
  await page.waitForFunction(()=>!document.querySelector('[data-testid="codevalanche-speed-option"]'))
  assert.equal(await pill.count()+await persistent.count()+await options.count(),0)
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
