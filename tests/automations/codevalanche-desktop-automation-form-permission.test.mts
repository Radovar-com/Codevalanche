import fs from 'node:fs/promises'
import path from 'node:path'
import assert from 'node:assert/strict'
import test, {type TestContext} from 'node:test'
import {createRequire} from 'node:module'
import ts from 'typescript'
import {build} from 'esbuild'
import {chromium} from '@playwright/test'
import {buildCodevalancheChromiumBundle,CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB} from '../_helpers/codevalancheChromiumComponentBundle.mts'
import {listCodevalancheScheduleWeekdays} from '../../lib/desktop/codevalancheDesktopAutomationSchedule.ts'
import { scriptLiteral } from '../_helpers/scriptLiteral.mts'
// Real React mounts the actual production Form function. Presentation controls
// are DOM doubles; native permission eligibility, parsing and picker view are
// production helpers. Fetch is deferred synthetic policy, never a CLI probe.
// The form's own rules (what is still missing, what a model choice fills in)
// and the composer's label functions are the production modules, not copies.
declare global {
 var __automationPermissionFormHarness: {
  change(patch:Record<string,unknown>):Promise<void>
  setHarnessMode(mode:unknown,patch:Record<string,unknown>):Promise<void>
  read():{requests:{aborted:boolean}[];saves:number;form:Record<string,unknown>}
  settle(index:number):Promise<void>
  settleWith(index:number,body:unknown):Promise<void>
 }
}
const root=process.cwd(),req=createRequire(path.join(root,'package.json'))
const read=(p:string)=>fs.readFile(path.join(root,p),'utf8')
const compile=(s:string)=>ts.transpileModule(s,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.React,esModuleInterop:true}}).outputText
const compileJsx=(s:string)=>ts.transpileModule(s,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true}}).outputText
const formSource=ts.createSourceFile('form.tsx',await read('app/studio/_components/codevalancheStudioAutomationForm.tsx'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX)
const formCode=formSource.statements.filter(n=>(ts.isFunctionDeclaration(n)&&n.name?.text==='CodevalancheStudioAutomationForm')||(ts.isVariableStatement(n)&&n.declarationList.declarations.some(d=>d.name.getText(formSource)==='WEEKDAYS'))).map(n=>n.getText(formSource)).join('\n')
const nativeSource=ts.createSourceFile('native.ts',await read('lib/ai/codevalancheNativePermission.ts'),ts.ScriptTarget.Latest,true)
const native=compile(nativeSource.statements.filter(n=>!ts.isImportDeclaration(n)).map(n=>n.getText(nativeSource)).join('\n'))
const registry=ts.createSourceFile('registry.ts',await read('lib/ai/codevalancheHarnessIds.ts'),ts.ScriptTarget.Latest,true)
const idsNode=registry.statements.find(n=>ts.isVariableStatement(n)&&n.declarationList.declarations.some(d=>d.name.getText(registry)==='CODEVALANCHE_HARNESS_IDS'))
assert.ok(idsNode)
const ids=compile(idsNode.getText(registry))
// The composer picker's own row-label functions, lifted out of the component
// file (which cannot be loaded here whole) and run for real.
const pickerSource=ts.createSourceFile('picker.tsx',await read('app/studio/_components/CodevalancheStudioModelPicker.tsx'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX)
const pickerLabelCode=pickerSource.statements.filter(n=>ts.isFunctionDeclaration(n)&&['getChatModelShortLabel','getChatModelTriggerShortLabel'].includes(n.name?.text??'')).map(n=>n.getText(pickerSource))
assert.equal(pickerLabelCode.length,2)
const runtime=async(p:string,f:string)=>read(path.relative(root,path.join(path.dirname(req.resolve(p+'/package.json')),'cjs',f)))
const providerContracts=compile(await read('lib/ai/codevalancheProviderContracts.ts'))
// One policy module: the form's labels and the readiness rules' effort rule are the composer's own.
const policy=compile(await read('app/studio/_components/codevalancheChatModelPolicy.ts'))
const base={react:await runtime('react','react.development.js'),'react-dom':await runtime('react-dom','react-dom.development.js'),'react-dom/client':await runtime('react-dom','react-dom-client.development.js'),scheduler:await runtime('scheduler','scheduler.development.js'),
 native,'../ai/codevalancheNativePermission.ts':native,'../../ai/codevalancheNativePermission.ts':native,'../../../lib/ai/codevalancheNativePermission.ts':native,'../ai/codevalancheHarnessRegistry.ts':ids,'../../ai/codevalancheHarnessRegistry.ts':ids,
 eligibility:compile(await read('lib/desktop/automations/codevalancheDesktopAutomationPermission.ts')),
 // The permission model reads the catalog through the generated reader, bundled here with its validator.
 '../../../lib/generated/contracts/workspace-routes/service-panel-reads.ts':(await build({entryPoints:[path.join(root,'lib/generated/contracts/workspace-routes/service-panel-reads.ts')],bundle:true,format:'cjs',platform:'browser',write:false})).outputFiles[0]!.text,
 './codevalancheStudioPermissionModes.ts':compile(await read('app/studio/_components/codevalancheStudioPermissionModes.ts')),
 model:compile(await read('app/studio/_components/codevalancheStudioNativePermissionModel.ts')),
 // The permission model builds its addresses from the generated route catalog (P07).
 '../../../lib/generated/contracts/workspace-routes/index.ts':compile(await read('lib/generated/contracts/workspace-routes/index.ts')),
 // The picker model names the harness's own mode the way Codex reports it (owner, 11 Oct 2026).
 '../../../lib/agent/codevalancheHarnessPermissionModeReport.ts':compile(await read('lib/agent/codevalancheHarnessPermissionModeReport.ts')),
 // ...and checks that mode's row by the lib rule the permissions route shares with the phone.
 '../../../lib/agent/codevalancheHarnessPermissionModeRow.ts':compile(await read('lib/agent/codevalancheHarnessPermissionModeRow.ts')),
 '../ai/codevalancheCodexBuiltInApprovalSettings.ts':compile(await read('lib/ai/codevalancheCodexBuiltInApprovalSettings.ts')),
 './codevalancheHarnessPermissionModeReport.ts':compile(await read('lib/agent/codevalancheHarnessPermissionModeReport.ts')),
 readiness:compile(await read('app/studio/_components/codevalancheStudioAutomationFormReadiness.ts')),
 policy,'./codevalancheChatModelPolicy.ts':policy,
 // The policy names its effort levels through the bundle (live defect #18); the real English copy behind the same contract.
 '../../../lib/localization/codevalancheStudioLocalization.ts':CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
 '../../../lib/ai/codevalancheProviderContracts.ts':providerContracts,'../codevalancheProviderContracts.ts':providerContracts,
 './providerIdentity.ts':compile(await read('lib/ai/providerIdentity.ts')),
 // 5 Dec 2026 (P18): the permission model asks through the route client with a time limit.
 '../../../lib/client-runtime/codevalancheRouteRequest.ts':compile(await read('lib/client-runtime/codevalancheRouteRequest.ts')),
 '../../../lib/ai/providers/zaiModelReasoningContract.ts':compile(await read('lib/ai/providers/zaiModelReasoningContract.ts')),
 pickerLabels:compile(pickerLabelCode.join('\n'))}
const FIXTURE_FORM={name:'fixture',description:'',instructions:'fixture',editingId:null,preset:'manual',time:'09:00',hourlyMinute:'0',weekday:'1',modelId:'fixture-model',connectionId:'fixture-account',harnessId:'',reasoningEffort:'',nativePermission:null,retryStrategy:'none',retryMaxAttempts:'3',retryBaseDelayMinutes:'1',retryMaxDelayMinutes:'15',retryCanceled:false,misfirePolicy:'skip',cooldownEnabled:false,cooldownAfterFailures:'3',cooldownMinutes:'30'}
async function mount(t:TestContext,harness:string,options:{models?:unknown[];form?:Record<string,unknown>;dual?:boolean}={}){
 const browser=await chromium.launch({headless:true,args:['--disable-gpu']});t.after(()=>browser.close());const page=await browser.newPage();const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));t.after(()=>assert.deepEqual(errors,[]));await page.route('http://127.0.0.1/automation-review',r=>r.fulfill({contentType:'text/html',body:'<div id="root"></div>'}));await page.goto('http://127.0.0.1/automation-review')
 const entry=compile(`import React,{useState,useEffect,useId,useLayoutEffect} from 'react';import {createRoot} from 'react-dom/client';import {createPortal} from 'react-dom';import {CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID,createCodevalancheNativePermissionFromCatalog,requiresCodevalancheNativePermissionSelection,revalidateCodevalancheNativePermission,supportsCodevalancheNativePermissionHarnessDefault} from 'native';import {hasCodevalancheDesktopAutomationPermission} from 'eligibility';import {fetchCodevalancheStudioNativePermissionCatalog as fetchPermissionCatalog,resolveCodevalancheStudioNativePermissionPickerView} from 'model';
 import {AUTOMATION_FORM_HARNESS_DEFAULT_EFFORT,AUTOMATION_FORM_MISSING_FIELD_LABEL_KEYS,automationPermissionWaitsForApproval,describeAutomationFormModelOptions,listAutomationFormMissingFields,resolveAutomationFormModelSelection,resolveAutomationFormReasoningEffort} from 'readiness';import {getChatModelAvailableIntelligence,getChatModelIntelligenceLabel,toCodevalancheChatModelPolicyOption} from 'policy';import {getChatModelTriggerShortLabel} from 'pickerLabels';
 // The harness's own mode is read by a hook that asks the host; here the test states it.
 const useCodevalancheStudioHarnessPermissionMode=()=>({mode:window.__harnessMode??null,status:'ready'});
 const studioT=(k,v)=>v?k+' '+JSON.stringify(v):k,listCodevalancheStudioSelectableModels=x=>x,codevalancheStudioAutomationCopy={retryStrategy:{none:'none',fixed:'fixed',exponential:'exponential'}};
 const useCodevalancheStudioLocalization=()=>({translator:{locale:'en',t:studioT},t:studioT});
 const getCodevalancheTimePresentation=()=>({locale:'en',timeFormat:'system'});
 const listCodevalancheScheduleWeekdays=${listCodevalancheScheduleWeekdays.toString()};
 const listCodevalancheStudioModelHarnessChoices=m=>m&&m.modelChoice&&m.modelChoice.harnessId?[{harnessId:m.modelChoice.harnessId,label:m.modelChoice.harnessId,isActive:true}]:[];
 const getCodevalancheStudioModelBrandDriverId=m=>m.provider||null,getCodevalancheStudioModelSourceLabel=m=>'source:'+m.provider;
 const ProviderOptionLabel=p=>React.createElement('span',null,p.detail?p.label+' · '+p.detail:p.label);
 const Box=p=>React.createElement('div',null,p.children),Button=p=>React.createElement('button',p,p.children),Input=p=>React.createElement('input',p),Textarea=p=>React.createElement('textarea',p);
 const SelectCtx=React.createContext(null);
 const Select=p=>{const[valueNode,setValueNode]=useState(null);return React.createElement(SelectCtx.Provider,{value:{choose:p.onValueChange||null,value:p.value,valueNode,setValueNode}},React.createElement('div',{'data-select-value':p.value},p.children))};
 // Radix mirrors the CHOSEN item's text into the closed trigger unless Select.Value is given its own children; the double does the same.
 const SelectItem=p=>{const c=React.useContext(SelectCtx);return React.createElement(React.Fragment,null,React.createElement('button',{type:'button',role:'option','data-value':p.value,onClick:()=>c.choose&&c.choose(p.value)},p.children),c.value===p.value&&c.valueNode?createPortal(p.children,c.valueNode):null)};
 const SelectValue=p=>{const c=React.useContext(SelectCtx);const placeholder=!c.value;return React.createElement('span',{'data-closed-select-value':'',ref:placeholder||p.children!==undefined?undefined:c.setValueNode},placeholder?p.placeholder:p.children)};
 // The searchable list of models, closed value and rows both in the page like the Select double.
 const CodevalancheStudioModelSelect=p=>React.createElement('div',{'data-select-value':p.value},React.createElement('span',{'data-closed-select-value':''},p.children),[...(p.first||[]),...p.models].map(o=>React.createElement('button',{key:o.value,type:'button',role:'option','data-value':o.value,onClick:()=>p.onValueChange(o.value)},o.label)));
 const Checkbox=props=>React.createElement('input',{...props,type:'checkbox','data-slot':'checkbox'});
 const Card=Box,Spinner=Box,SelectContent=Box,SelectTrigger=Box;
 function CodevalancheStudioNativePermissionPicker(p){const view=resolveCodevalancheStudioNativePermissionPickerView({harnessId:p.harnessId,catalog:p.catalog,selectedProfileId:p.value?.value??p.preferredProfileId,policyReady:p.policyReady,vocabulary:p.vocabulary,discoveryStatus:p.discoveryStatus});return React.createElement('output',{'data-testid':'picker','data-unselected-label':p.unselectedLabel||''},JSON.stringify(view));}
 ${formCode}
 let change,latest,saves=0;
 const requests=[];
 window.fetch=(url,init)=>new Promise(resolve=>requests.push({url,init,resolve}));
 function fetchCodevalancheStudioNativePermissionCatalog(input){
  // The route client gives the request its own signal (the caller's plus a time limit), so the
  // request this call opened is the one it pushed, not one carrying the caller's signal object.
  const opened=requests.length;
  const result=fetchPermissionCatalog(input);
  const request=requests[opened];
  if(!request)throw new Error('Permission catalog did not open a fixture request');
  request.result=result;
  return result;
 }
 // Keep negative assertions behind the response handler and the ensuing React effects.
 async function flush(update){
  window.IS_REACT_ACT_ENVIRONMENT=true;
  try{await React.act(update)}finally{window.IS_REACT_ACT_ENVIRONMENT=false}
 }
 const settleWith=(index,body)=>flush(async()=>{
  const request=requests[index];
  request.resolve(Response.json(body));
  await request.result;
 });
 const MODELS=${scriptLiteral(options.models??[])};
 function App(){const[form,setForm]=useState(${scriptLiteral({...FIXTURE_FORM,harnessId:harness,...options.form})});useLayoutEffect(()=>{latest=form},[form]);change=patch=>setForm(f=>({...f,...patch}));return React.createElement(React.Fragment,null,${options.dual?'["first","second"]':'["first"]'}.map(key=>React.createElement(CodevalancheStudioAutomationForm,{key,workspaceRoot:'C:/synthetic/workspace',form,setForm,models:MODELS,isSaving:false,error:null,onSave:()=>{saves++}})))}
 const root=createRoot(document.getElementById('root'));
 window.__automationFormMounted=flush(()=>root.render(React.createElement(App)));
 window.__automationPermissionFormHarness={
  change:patch=>flush(()=>change(patch)),
  setHarnessMode:(mode,patch)=>flush(()=>{window.__harnessMode=mode;change(patch)}),
  read:()=>({requests:requests.map(r=>({aborted:r.init.signal.aborted})),saves,form:latest}),
  settle:i=>settleWith(i,{ok:true,harnessId:'codex',providerSupported:true,profiles:[{id:':workspace',description:null,allowed:true}]}),
  settleWith,
 };`)
 const modules={...base,entry};await page.addScriptTag({content:`(()=>{const factories={${Object.entries(modules).map(([id,s])=>`${scriptLiteral(id)}:function(module,exports,require,process){${s}\n}`).join(',')}};const cache={},process={env:{NODE_ENV:'development'}};function require(id){if(cache[id])return cache[id].exports;const m={exports:{}};cache[id]=m;if(!factories[id])throw Error(id);factories[id](m,m.exports,require,process);return m.exports}require('entry')})()`});await page.evaluate(()=>Reflect.get(window,'__automationFormMounted'));return page
}
test('the browser Automations port publishes the form permission predicate', async () => {
  const publicPort = await import('../../lib/desktop/automations/index.ts')
  const implementation = await import('../../lib/desktop/automations/codevalancheDesktopAutomationPermission.ts')
  assert.equal(publicPort.hasCodevalancheDesktopAutomationPermission, implementation.hasCodevalancheDesktopAutomationPermission)
})

for(const harness of ['deepseek-harness'])test(`actual Form: ${harness} has no fictional picker/fetch and Save is enabled`,async t=>{
 const p=await mount(t,harness);assert.equal(await p.locator('[data-testid=picker]').count(),0);assert.equal((await p.evaluate(()=>__automationPermissionFormHarness.read())).requests.length,0);assert.equal(await p.getByRole('button',{name:'studio.remaining.createAutomation'}).isEnabled(),true)
})
// Owner, 11 Oct 2026: Gemini CLI's own modes are offered once its CLI answers
// with them; a pick is never required, so Save never waits on them.
test('actual Form: gemini-cli offers its own modes once its CLI answers, and Save never waits on them',async t=>{
 const p=await mount(t,'gemini-cli');const create=p.getByRole('button',{name:'studio.remaining.createAutomation'})
 assert.equal((await p.evaluate(()=>__automationPermissionFormHarness.read())).requests.length,1,'its catalogue is asked for')
 assert.equal(await p.locator('[data-testid=picker]').count(),0,'no control before Gemini answered');assert.equal(await create.isEnabled(),true)
 await p.evaluate(()=>__automationPermissionFormHarness.settleWith(0,{ok:true,harnessId:'gemini-cli',providerSupported:true,profiles:['default','auto_edit','yolo','plan'].map(id=>({id,description:null,allowed:true}))}))
 const view=JSON.parse(await p.getByTestId('picker').textContent()??'null')
 assert.deepEqual(view.rows.map((row:{id:string})=>row.id),['default','auto_edit','yolo','plan'])
 assert.deepEqual(view.rows.map((row:{labelKey:string})=>row.labelKey),['studio.permission.gemini.default.label','studio.permission.gemini.autoEdit.label','studio.permission.gemini.yolo.label','studio.permission.gemini.plan.label'])
 assert.deepEqual((await p.evaluate(()=>__automationPermissionFormHarness.read())).form.nativePermission,
  {contractId:'gemini-cli',value:'codevalanche:harness-default',native:{approvalMode:'codevalanche:harness-default'}},'a new automation starts on Gemini\'s own setting: nothing is sent')
 assert.equal(await create.isEnabled(),true)
 await p.evaluate(()=>__automationPermissionFormHarness.change({nativePermission:{contractId:'gemini-cli',value:'auto_edit',native:{approvalMode:'auto_edit'}}}))
 assert.equal(JSON.parse(await p.getByTestId('picker').textContent()??'null').checkedProfileId,'auto_edit');assert.equal(await create.isEnabled(),true)

 const silent=await mount(t,'gemini-cli')
 await silent.evaluate(()=>__automationPermissionFormHarness.settleWith(0,{ok:true,harnessId:'gemini-cli',providerSupported:false,profiles:[]}))
 assert.equal(await silent.locator('[data-testid=picker]').count(),0,'a CLI that declared no modes gets no control')
 assert.equal((await silent.evaluate(()=>__automationPermissionFormHarness.read())).form.nativePermission,null)
 assert.equal(await silent.getByRole('button',{name:'studio.remaining.createAutomation'}).isEnabled(),true)
})
for(const harness of ['codex','claude-code','zcode','future-harness',''])test(`actual Form: ${harness||'missing'} remains unable to save without its required/valid binding`,async t=>{
 // Owner rule: a control that cannot act is hidden, never shown disabled.
 const p=await mount(t,harness);assert.equal(await p.getByRole('button',{name:'studio.remaining.createAutomation'}).count(),0)
})
test('actual Form A-B-A aborts old policy; exact fresh profile enables Save',async t=>{
 const p=await mount(t,'codex');await p.evaluate(()=>__automationPermissionFormHarness.change({harnessId:'gemini-cli'}));await p.evaluate(()=>__automationPermissionFormHarness.change({harnessId:'codex',nativePermission:{contractId:'codex',value:':workspace',native:{permissions:':workspace'}}}));
 await p.evaluate(()=>__automationPermissionFormHarness.settle(0));assert.equal(await p.getByRole('button',{name:'studio.remaining.createAutomation'}).count(),0);
 // Gemini CLI's own catalogue was asked for in between (owner, 11 Oct 2026) and is withdrawn too.
 const requests=(await p.evaluate(()=>__automationPermissionFormHarness.read())).requests;assert.equal(requests.length,3);assert.equal(requests[0].aborted,true);assert.equal(requests[1].aborted,true)
 await p.evaluate(()=>__automationPermissionFormHarness.settle(1));assert.equal(await p.getByRole('button',{name:'studio.remaining.createAutomation'}).count(),0,'a withdrawn answer enables nothing')
 await p.evaluate(()=>__automationPermissionFormHarness.settle(2));assert.equal(await p.getByRole('button',{name:'studio.remaining.createAutomation'}).isEnabled(),true)
})

// Q36 (0.2.7811): every visible field filled, Codex chosen, and Create did
// nothing — the permission mode was the one thing missing, and nothing said so.
const CODEX_FIXTURE_MODEL={id:'fixture-model',label:'GPT-5.6 Luna',provider:'codex',reasoningEfforts:['low','medium','high'],defaultReasoningEffort:'medium',
 modelChoice:{connectionId:'fixture-account',driverId:'codex',modelId:'gpt-5.6-luna',harnessId:'codex'}}
// The Select double renders each item as a plain element with role=option; its
// text is matched whole, so "6-Astra" does not also match "GPT-6-Astra".
// Owner, 12 Oct 2026: short name keeps Codex's spelling ("GPT-6-Astra" -> "6-Astra").
const optionNamed=(p:Awaited<ReturnType<typeof mount>>,text:string)=>p.locator('[role=option]').filter({hasText:new RegExp('^'+text.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'$')})
const statusOf=(p:Awaited<ReturnType<typeof mount>>)=>p.getByTestId('codevalanche-automation-form-status')

test('I3 routine edits inherit the current coordinator binding and keep prompt/schedule editable',async t=>{
 const p=await mount(t,'codex',{models:[],form:{editingId:'atm_mission_'+'a'.repeat(32),name:'Daily review',instructions:'Exact approved prompt',preset:'daily'}})
 assert.equal(await p.getByText('studio.remaining.model',{exact:true}).count(),0)
 assert.equal(await p.getByTestId('codevalanche-automation-coordinator-binding').textContent(),'studio.remaining.automation.usesCoordinator')
 assert.equal((await p.evaluate(()=>__automationPermissionFormHarness.read())).requests.length,0)
 assert.equal(await p.getByRole('button',{name:'studio.remaining.saveChanges'}).isEnabled(),true)
 await p.locator('textarea').fill('Owner edited prompt')
 assert.equal((await p.evaluate(()=>__automationPermissionFormHarness.read())).form.instructions,'Owner edited prompt')
 assert.equal(await p.getByText('studio.remaining.schedule',{exact:true}).count(),1)
})

test('two mounted automation forms each describe Save with their own status region',async t=>{
 // A name is missing and each harness has answered: Save shows, and says why it cannot save yet.
 const p=await mount(t,'codex',{dual:true,models:[CODEX_FIXTURE_MODEL],form:{name:'',instructions:'Say pong.',reasoningEffort:'low'}})
 const pending=(await p.evaluate(()=>__automationPermissionFormHarness.read())).requests
 for(let index=0;index<pending.length;index++)await p.evaluate(i=>__automationPermissionFormHarness.settle(i),index)
 const links=await statusOf(p).evaluateAll(nodes=>nodes.map(node=>({id:node.id,describedBy:node.parentElement?.querySelector('button[aria-describedby]')?.getAttribute('aria-describedby')})))
 assert.equal(links.length,2)
 assert.equal(new Set(links.map(link=>link.id)).size,2,'one form must not expose the other form\'s reason')
 for(const link of links)assert.equal(link.describedBy,link.id)
})
test('Q36: a form missing only its permission mode says so beside Create, and stops saying so once one is chosen',async t=>{
 const p=await mount(t,'codex',{models:[CODEX_FIXTURE_MODEL],form:{name:'QA ping',instructions:'Say pong.',reasoningEffort:'low'}})
 const create=p.getByRole('button',{name:'studio.remaining.createAutomation'})
 // Hidden, not disabled (owner rule); the reason stays where Create appears.
 assert.equal(await create.count(),0)
 assert.equal(await statusOf(p).textContent(),'studio.remaining.automation.stillNeeded {"fields":"studio.remaining.automation.permissions"}')
 assert.equal(await p.getByTestId('picker').getAttribute('data-unselected-label'),'studio.remaining.automation.choosePermissionMode',
  'the picker is told a mode is still to be chosen, so it cannot read like one is')
 await p.evaluate(()=>__automationPermissionFormHarness.change({nativePermission:{contractId:'codex',value:':workspace',native:{permissions:':workspace'}}}))
 const pending=(await p.evaluate(()=>__automationPermissionFormHarness.read())).requests
 await p.evaluate(index=>__automationPermissionFormHarness.settle(index),pending.length-1)
 assert.equal(await create.isEnabled(),true)
 assert.equal(await statusOf(p).textContent(),'')
 assert.equal(await create.getAttribute('aria-describedby'),null)
})

// Lot E (E4, D4-c): an automation on a mode that always asks stops at its first
// change and waits for someone; the form says so under the permission field.
// Only Codex "Ask for approval" (asking for real since Q80) and Claude Code
// "Manual"; "Approve for me" and "Accept edits" ask only sometimes.
test('D4-c: a permission mode that always asks says runs will wait for approval; the others say nothing',async t=>{
 const note=(p:Awaited<ReturnType<typeof mount>>)=>p.getByTestId('codevalanche-automation-approval-note')
 const codex=await mount(t,'codex',{models:[CODEX_FIXTURE_MODEL],form:{name:'QA ping',instructions:'Say pong.'}})
 for(const [value,waits] of [[':read-only',true],['on-request:read-only',true],[':workspace',false],[':danger-full-access',false]] as const){
  await codex.evaluate(v=>__automationPermissionFormHarness.change({nativePermission:{contractId:'codex',value:v,native:{permissions:v}}}),value)
  assert.equal(await note(codex).count(),waits?1:0,`codex ${value}`)
  if(waits)assert.equal(await note(codex).textContent(),'studio.remaining.automation.waitsForApproval')
 }
 const claude=await mount(t,'claude-code',{form:{name:'QA ping',instructions:'Say pong.'}})
 for(const [value,waits] of [['manual',true],['auto',false],['acceptEdits',false]] as const){
  await claude.evaluate(v=>__automationPermissionFormHarness.change({nativePermission:{contractId:'claude-code',value:v,native:{permissionMode:v}}}),value)
  assert.equal(await note(claude).count(),waits?1:0,`claude-code ${value}`)
 }
 // Owner, 11 Oct 2026: with nothing picked, the mode the harness reports decides.
 const harnessOwn=(p:Awaited<ReturnType<typeof mount>>,harnessId:string,key:string,mode:unknown)=>p.evaluate(([h,k,m])=>{
  return __automationPermissionFormHarness.setHarnessMode(m,{nativePermission:{contractId:h,value:'codevalanche:harness-default',native:{[k as string]:'codevalanche:harness-default'}}})
 },[harnessId,key,mode] as const)
 for(const [mode,waits] of [
  [{harnessId:'codex',modeId:':read-only',approvalPolicy:'on-request',approvalsReviewer:'user'},true],
  [{harnessId:'codex',modeId:':workspace',approvalPolicy:'on-request',approvalsReviewer:'auto_review'},false],
  [null,false],
 ] as const){
  await harnessOwn(codex,'codex','permissions',mode)
  assert.equal(await note(codex).count(),waits?1:0,`codex harness mode ${scriptLiteral(mode)}`)
 }
 for(const [mode,waits] of [[{harnessId:'claude-code',modeId:'default'},true],[{harnessId:'claude-code',modeId:'acceptEdits'},false]] as const){
  await harnessOwn(claude,'claude-code','permissionMode',mode)
  assert.equal(await note(claude).count(),waits?1:0,`claude-code harness mode ${mode.modeId}`)
 }
})

// Owner, 11 Oct 2026: a new automation starts on the harness's own mode, as a
// conversation does (nothing of Codevalanche's is sent); an edited one keeps its own.
test('a new automation starts on the harness\'s own mode once the harness answers; an edited one is not changed',async t=>{
 const p=await mount(t,'codex',{models:[CODEX_FIXTURE_MODEL],form:{name:'QA ping',instructions:'Say pong.'}})
 const create=p.getByRole('button',{name:'studio.remaining.createAutomation'})
 assert.equal(await create.count(),0,'nothing is assumed before the harness answers')
 await p.evaluate(()=>__automationPermissionFormHarness.settle(0))
 assert.deepEqual((await p.evaluate(()=>__automationPermissionFormHarness.read())).form.nativePermission,
  {contractId:'codex',value:'codevalanche:harness-default',native:{permissions:'codevalanche:harness-default'}})
 assert.equal(await create.isEnabled(),true)
 assert.equal(await statusOf(p).textContent(),'')
 const edited=await mount(t,'codex',{models:[CODEX_FIXTURE_MODEL],form:{name:'QA ping',instructions:'Say pong.',editingId:'automation-1'}})
 await edited.evaluate(()=>__automationPermissionFormHarness.settle(0))
 assert.equal((await edited.evaluate(()=>__automationPermissionFormHarness.read())).form.nativePermission,null)
 assert.equal(await edited.getByRole('button',{name:'studio.remaining.saveChanges'}).count(),0)
})

test('Q36: an empty draft names every missing field in the order the form shows them',async t=>{
 const p=await mount(t,'',{models:[CODEX_FIXTURE_MODEL],form:{name:'',instructions:'',modelId:'',connectionId:''}})
 assert.equal(await statusOf(p).textContent(),
  'studio.remaining.automation.stillNeeded {"fields":"studio.remaining.name, studio.remaining.instructions, studio.remaining.model"}')
})

test('a change check can be enabled, redirected to a root file and removed', async t => {
 const page = await mount(t, 'deepseek-harness')
 const toggle = page.getByRole('checkbox', {name:'studio.automation.changes.label'})
 const file = () => page.evaluate(() => __automationPermissionFormHarness.read().form.watchFile)
 await toggle.check({timeout:3000})
 assert.equal(await file(), 'README.md')
 await optionNamed(page, 'Cargo.toml').click({timeout:3000})
 assert.equal(await file(), 'Cargo.toml')
 assert.equal(await optionNamed(page, 'fixed').count(), 0)
 await toggle.uncheck({timeout:3000})
 assert.equal(await file(), '')
 assert.equal(await optionNamed(page, 'fixed').count(), 1)
})

// Q33, Q34, Q19: the model decides the harness, as in the composer; the effort
// is the harness's own default until the person picks a level (owner, 9-10 Oct
// 2026); models and efforts read in the composer's own words.
test('Q33/Q34/Q19: choosing a model fills in its harness and leaves the effort on Default, in the composer words',async t=>{
 const astra={id:'codex:gpt-6-astra',label:'GPT-6-Astra',provider:'codex',reasoningEfforts:['low','medium','high','xhigh'],defaultReasoningEffort:'medium',
  modelChoice:{connectionId:'acct-1',driverId:'codex',modelId:'gpt-6-astra',harnessId:'codex'}}
 const mini={id:'openai:gpt-4o-mini',label:'GPT-4o Mini',provider:'openai',reasoningEfforts:[],defaultReasoningEffort:null,
  modelChoice:{connectionId:'key-1',driverId:'openai',modelId:'gpt-4o-mini',harnessId:'codex'}}
 const p=await mount(t,'',{models:[astra,mini],form:{modelId:'',connectionId:'',name:'QA ping',instructions:'Say pong.'}})
 // Every option names its source, as the composer's rows do (owner, 11 Oct 2026).
 assert.equal(await optionNamed(p,'6-Astra · source:codex').count(),1,'the composer calls it "6-Astra"')
 assert.equal(await optionNamed(p,'4o Mini · source:openai').count(),1)
 assert.equal(await optionNamed(p,'GPT-6-Astra · source:codex').count(),0)
 await optionNamed(p,'6-Astra · source:codex').click()
 await p.waitForFunction(()=>__automationPermissionFormHarness.read().form.modelId==='codex:gpt-6-astra')
 const form=(await p.evaluate(()=>__automationPermissionFormHarness.read())).form
 assert.deepEqual({modelId:form.modelId,connectionId:form.connectionId,harnessId:form.harnessId,reasoningEffort:form.reasoningEffort,nativePermission:form.nativePermission},
  {modelId:'codex:gpt-6-astra',connectionId:'acct-1',harnessId:'codex',reasoningEffort:'',nativePermission:null},
  'one runnable harness is filled in, no effort is imposed, and the permission mode is still the person\'s to choose')
 for(const label of ['Light','Medium','High'])assert.equal(await optionNamed(p,label).count(),1,`effort ${label}`)
 for(const raw of ['low','medium','high'])assert.equal(await optionNamed(p,raw).count(),0,`raw effort ${raw} is not shown`)
 assert.equal(await optionNamed(p,'studio.core.effortDefault').count(),1,'Default is offered, in the composer\'s word')
 assert.equal(await p.getByTestId('picker').count(),1,'Codex asks for a permission mode')
 const effortNow=async()=>(await p.evaluate(()=>__automationPermissionFormHarness.read())).form.reasoningEffort
 await optionNamed(p,'High').click()
 await p.waitForFunction(()=>__automationPermissionFormHarness.read().form.reasoningEffort==='high')
 assert.equal(await effortNow(),'high')
 await optionNamed(p,'studio.core.effortDefault').click()
 await p.waitForFunction(()=>__automationPermissionFormHarness.read().form.reasoningEffort==='')
 assert.equal(await effortNow(),'','Default can be chosen back')
 await optionNamed(p,'High').click()
 await p.waitForFunction(()=>__automationPermissionFormHarness.read().form.reasoningEffort==='high')
 await optionNamed(p,'4o Mini · source:openai').click()
 await p.waitForFunction(()=>__automationPermissionFormHarness.read().form.modelId==='openai:gpt-4o-mini')
 assert.equal(await effortNow(),'','a model with no effort does not keep one')
})

// Owner, 12 Oct 2026: a CLOSED model selector names the model only, on every
// surface; how it is paid for is said only in the open list.
test('the closed Model field names the chosen model only; the open options still name their source',async t=>{
 const astra={id:'codex:gpt-6-astra',label:'GPT-6-Astra',provider:'codex',reasoningEfforts:[],defaultReasoningEffort:null,
  modelChoice:{connectionId:'acct-1',driverId:'codex',modelId:'gpt-6-astra',harnessId:'codex'}}
 const astraByKey={id:'openai:gpt-6-astra',label:'GPT-6-Astra',provider:'openai',reasoningEfforts:[],defaultReasoningEffort:null,
  modelChoice:{connectionId:'key-1',driverId:'openai',modelId:'gpt-6-astra',harnessId:'codex'}}
 const p=await mount(t,'',{models:[astra,astraByKey],form:{modelId:'',connectionId:'',name:'QA ping',instructions:'Say pong.'}})
 const closedModel=(modelId:string)=>p.locator(`[data-select-value="${modelId}"] [data-closed-select-value]`)
 assert.equal(await p.locator('[data-closed-select-value]',{hasText:/^studio\.remaining\.selectAModel$/}).count(),1,'the placeholder until a model is chosen')
 for(const [option,modelId] of [['6-Astra · source:codex',astra.id],['6-Astra · source:openai',astraByKey.id]]){
  await optionNamed(p,option).click()
  await closedModel(modelId).filter({hasText:/^6-Astra$/}).waitFor()
  assert.equal(await closedModel(modelId).count(),1,modelId)
  assert.equal((await closedModel(modelId).textContent())?.trim(),'6-Astra',`${modelId}: the name, never the source`)
  assert.equal(await optionNamed(p,option).count(),1,'the open option keeps its source')
 }
})

test('a saved effort the model no longer declares reads as Default and does not block Save',async t=>{
 const p=await mount(t,'codex',{models:[CODEX_FIXTURE_MODEL],form:{name:'QA ping',instructions:'Say pong.',reasoningEffort:'xhigh',
  nativePermission:{contractId:'codex',value:':workspace',native:{permissions:':workspace'}}}})
 const pending=(await p.evaluate(()=>__automationPermissionFormHarness.read())).requests
 await p.evaluate(index=>__automationPermissionFormHarness.settle(index),pending.length-1)
 const effortSelect=p.locator('[data-select-value]:has([role=option][data-value="low"])')
 assert.equal(await effortSelect.count(),1)
 assert.notEqual(await effortSelect.getAttribute('data-select-value'),'xhigh','the control does not show a level the model does not offer')
 assert.equal(await optionNamed(p,'studio.core.effortDefault').count(),1)
 assert.equal(await statusOf(p).textContent(),'')
 assert.equal(await p.getByRole('button',{name:'studio.remaining.createAutomation'}).isEnabled(),true)
})

// The shared picker, mounted for real, with the one prop only Automations passes.
async function mountPicker(t:TestContext,unselectedLabel:string|null,harnessModeState:unknown=null){
 const browser=await chromium.launch({headless:true,args:['--disable-gpu']});t.after(()=>browser.close());const page=await browser.newPage();const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));t.after(()=>assert.deepEqual(errors,[]));
 await page.setContent('<div id="root"></div>');
 const script=await buildCodevalancheChromiumBundle({
  stubsByModule:{'lib/localization/codevalancheStudioLocalization':CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,'lib/localization/codevalancheStudioControlLocalization':'exports.formatCodevalancheStudioNativePermissionLabel=(h,l)=>h+" permission: "+l;'},
  entry: `import React,{useState} from 'react';import {createRoot} from 'react-dom/client';import {CodevalancheStudioNativePermissionPicker} from './app/studio/_components/CodevalancheStudioNativePermissionPicker';
   let chosen=[];const catalog={harnessId:'codex',providerSupported:true,profiles:[{id:':read-only',description:null,allowed:true},{id:':workspace',description:null,allowed:true}]};
   function App(){const[value,setValue]=useState(null);return <CodevalancheStudioNativePermissionPicker harnessId="codex" catalog={catalog} value={value} policyReady={true} preferredProfileId={null} vocabulary={null} discoveryStatus="ready" unselectedLabel={${scriptLiteral(unselectedLabel??undefined)}} harnessModeState={${scriptLiteral(harnessModeState)}} onChange={v=>{chosen.push(v);setValue(v)}}/>};
   createRoot(document.getElementById('root')).render(<App/>);window.__pickerChosen=()=>chosen;`,
 });
 await page.addScriptTag({content:script});
 await page.getByTestId('codevalanche-native-permission-picker').waitFor();
 await page.getByTestId('codevalanche-native-permission-picker').press('Enter');
 await page.getByRole('menu').waitFor();return page;
}
test('Q36: the real picker names no mode and checks no row while an explicit choice is pending',async t=>{
 const p=await mountPicker(t,'Choose a mode')
 const trigger=p.getByTestId('codevalanche-native-permission-picker')
 assert.equal((await trigger.textContent())?.trim(),'Choose a mode')
 assert.equal(await trigger.getAttribute('aria-label'),'Codex permission: Choose a mode')
 assert.equal(await trigger.getAttribute('data-permission-mode'),'')
 assert.equal(await p.locator('[role=menuitemradio][aria-checked=true]').count(),0,'no row reads as already chosen')
 await p.locator('[role=menuitemradio][data-permission-mode=":workspace"]').click()
 assert.deepEqual(await p.evaluate(()=>(window as unknown as {__pickerChosen():unknown[]}).__pickerChosen()),[{contractId:'codex',value:':workspace',native:{permissions:':workspace'}}])
 assert.notEqual((await trigger.textContent())?.trim(),'Choose a mode')
 assert.equal(await trigger.getAttribute('data-permission-mode'),':workspace')
})
test('the composer, which passes no unselected label, opens on the mode the harness reports',async t=>{
 const p=await mountPicker(t,null,{mode:{harnessId:'codex',modeId:':read-only',approvalPolicy:'on-request',approvalsReviewer:'user'},status:'ready'})
 const trigger=p.getByTestId('codevalanche-native-permission-picker')
 assert.equal(await trigger.getAttribute('data-permission-mode'),':read-only')
 assert.equal(await trigger.getAttribute('data-permission-source'),'harness')
 assert.deepEqual(await p.locator('[role=menuitemradio][aria-checked=true]').evaluateAll(rows=>rows.map(row=>row.getAttribute('data-permission-mode'))),[':read-only'],
  'the harness\'s own mode is the checked row')
 assert.deepEqual(await p.locator('[role=menuitemradio]').evaluateAll(rows=>rows.map(row=>row.getAttribute('data-permission-mode'))),[':read-only',':workspace'],
  'only the harness\'s own modes are listed')
})
test('the composer, with the harness silent, names and checks no mode',async t=>{
 const p=await mountPicker(t,null,{mode:null,status:'ready'})
 const trigger=p.getByTestId('codevalanche-native-permission-picker')
 assert.equal(await trigger.getAttribute('data-permission-mode'),'')
 assert.equal((await trigger.textContent())?.trim(),'','the icon alone stands for the control')
 assert.equal(await trigger.getAttribute('aria-label'),'AI app permissions')
 assert.equal(await p.locator('[role=menuitemradio][aria-checked=true]').count(),0)
})
