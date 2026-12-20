import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// The real worker panel mounts the real AgentChatContainer. Only visual leaves
// are probes; model restore, discovery, permissions, drafts and Send are real.
const empty = "module.exports=new Proxy({__esModule:true},{get:(o,k)=>k in o?o[k]:()=>null});"
const panelProbe = `const R=require('react');const Real=require('@/app/studio/_components/CodevalancheStudioChatPanel.tsx').CodevalancheStudioChatPanel;exports.CodevalancheStudioChatPanel=p=>{
  window.__panels[p.conversationId]=p;
  return R.createElement('section',{'data-testid':'composer-'+p.conversationId},R.createElement(Real,p))};`

async function fixtureScript() {
  return buildCodevalancheChromiumBundle({ sourceRevision: process.env.CODEVALANCHE_WORKER_AUTHORITY_BASELINE, stubsBySpec: {
    "next/navigation": "exports.useRouter=()=>({push(){},refresh(){},replace(){}});exports.useSearchParams=()=>new URLSearchParams();exports.usePathname=()=>'/studio';",
    "next/link": "const R=require('react');module.exports=p=>R.createElement('a',p,p.children);",
    "next/image": "const R=require('react');module.exports=p=>R.createElement('img',p);",
    "lucide-react": CODEVALANCHE_ICON_STUB,
    "@/app/studio/_components/CodevalancheStudioChatPanel": panelProbe,
  }, stubsByModule: {
    "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
    "app/studio/_components/CodevalancheStudioPromptTimeline": empty,
    "app/studio/_components/CodevalancheStudioComposerAnnotationChips": empty,
    "app/studio/_components/CodevalancheStudioComposerFigmaChip": empty,
    "app/studio/_components/CodevalancheAgentHandoff": empty,
    "app/studio/_components/CodevalancheStudioPaneChrome": "const R=require('react');exports.CodevalancheStudioPaneHeader=p=>R.createElement('header',null,p.children,p.controls);",
  }, entry: `
    import React from 'react';import{createRoot}from'react-dom/client';
    import { unstable_IdlePriority, unstable_scheduleCallback } from 'scheduler';
    window.__afterWorkerWork=()=>new Promise(resolve=>unstable_scheduleCallback(unstable_IdlePriority,resolve));
    import{AgentChatContainer}from'@/app/studio/_components/containers/AgentChatContainer';
    import{CodevalancheStudioProjectWorkerPanel}from'@/app/studio/_components/CodevalancheStudioProjectWorkerPanel';
    import{TooltipProvider}from'@/components/ui/tooltip';
    import{writeStoredAppModelPreference,writeStoredComposerDraftState,buildStudioChatComposerDraft}from'@/app/studio/_components/containers/studioComposerDraftStorage';
    window.codevalancheDesktop={enabled:true,source:'local-sidecar',platform:'windows'};
    window.__panels={};window.__requests=[];window.__errors=[];
    const config=window.__fixtureConfig??{},subject={tenantId:'tenant-fixture',userId:'owner-fixture'};
    const workspace={id:'workspace-fixture',tenantId:subject.tenantId,ownerId:subject.userId,name:'Fixture',rootDir:'C:/isolated/fixture',slug:'fixture',templateId:'general_code_project',createdAt:'2026-11-13T00:00:00Z',updatedAt:'2026-11-13T00:00:00Z',gitInitialized:false,latestCommitSha:null,projectContextId:null};
    const terra={connectionId:'codex-fixture',driverId:'codex',modelId:'gpt-6.1-terra',harnessId:'codex'};
    const sonnet={connectionId:'claude-fixture',driverId:'anthropic-cli',modelId:'claude-sonnet-5-5',harnessId:'claude-code'};
    const haiku={...sonnet,modelId:'claude-haiku-5-5'};
    const local={connectionId:'local-fixture',driverId:'creator-local',modelId:'lfm2.5:24b-a2b',harnessId:'codex'};
    const row=(id,label,choice)=>({id,label,provider:choice.driverId,providerId:choice.driverId,providerStatus:'ready',isDefault:id.startsWith('codex:'),modelChoice:choice,harnessAvailability:[{harnessId:choice.harnessId,executable:true,reason:null}]});
    const allModels=[row('codex:gpt-6.1-terra','GPT 6.1 Terra',terra),row('claude:claude-sonnet-5-5','Claude Sonnet 5.5',sonnet),row('claude:claude-haiku-5-5','Claude Haiku 5.5',haiku),row('creator-local:lfm2.5:24b-a2b','LFM2.5',local)];
    let models=config.onlyTerra?allModels.slice(0,1):config.foreignAccount?allModels.map(m=>m.modelChoice.driverId==='anthropic-cli'?{...m,modelChoice:{...m.modelChoice,connectionId:'foreign-account'}}:m):allModels;
    const report=(id,worker=false)=>{const choice=id==='worker-b'?haiku:id==='worker-local'?local:sonnet;return {workspaceId:workspace.id,workspaceName:'Fixture',entries:[],entryTotal:0,promptPresets:[],generatedAt:'2026-11-13T00:00:00Z',modelId:worker?choice.driverId+':'+choice.modelId:'codex:gpt-6.1-terra',modelPreference:worker?{modelChoice:choice,reasoningEffort:null}:null,permissionMode:worker?(choice.harnessId==='claude-code'?'bypassPermissions':':danger-full-access'):null,goals:[]}};
    window.__heldReports=[];window.__heldModels=[];window.__releaseModels=()=>{for(const done of window.__heldModels.splice(0))done()};window.__setModels=mode=>{models=mode==='all'?allModels:mode==='terra'?allModels.slice(0,1):allModels.map(m=>m.modelChoice.driverId==='anthropic-cli'?{...m,modelChoice:{...m.modelChoice,connectionId:'foreign-account'}}:m);window.dispatchEvent(new Event('codevalanche-desktop-provider-runtime-changed'))};
    window.__releaseReports=()=>{for(const done of window.__heldReports.splice(0))done()};
    window.fetch=async(url,init={})=>{
      url=String(url);const u=new URL(url,location.href),method=init.method||'GET';let body=null;try{body=JSON.parse(init.body)}catch{}
      window.__requests.push({url,method,body});
      const json=x=>new Response(JSON.stringify(x),{headers:{'content-type':'application/json'}});
      if(u.pathname==='/api/codevalanche-desktop/models'){const answer={ok:true,models:structuredClone(models),defaultModelId:models[0].id,connections:[],configuredConnectionInventory:{entries:[]}};if(window.__holdNextModels){window.__holdNextModels=false;return new Promise(resolve=>window.__heldModels.push(()=>resolve(json(answer))))}return json(answer)}
      if(u.pathname==='/api/codevalanche-desktop/permissions'){
        const h=u.searchParams.get('harnessId');const profile=(id,native)=>({id,label:id,description:id,allowed:true,native});
        return json({ok:true,harnessId:h,providerSupported:true,profiles:h==='claude-code'?[profile('default',{permissionMode:'default'}),profile('bypassPermissions',{permissionMode:'bypassPermissions'})]:[profile(':read-only',{permissions:':read-only'}),profile(':danger-full-access',{permissions:':danger-full-access'})]});
      }
      const workerReport=u.pathname.match(/conversations\\/(worker-[^/]+)\\/report$/);
      if(workerReport){const answer={ok:true,report:report(workerReport[1],true),agentLoopHistory:[]};if(config.holdWorkerA&&workerReport[1]==='worker-a')return new Promise(resolve=>window.__heldReports.push(()=>resolve(json(answer))));return json(answer)}
      if(u.pathname==='/api/codevalanche-desktop/agent/runs'&&method==='POST')return json({ok:false,error:'fixture_stop_after_observed_admission'});
      if(u.pathname==='/api/codevalanche-desktop/agent/runs')return json({ok:true,runs:[]});
      if(u.pathname.endsWith('/studio-ui-state'))return json({ok:true,state:{version:1,lastModelPreference:{modelId:models[0].id,reasoningEffort:null},workspaces:{},composerDrafts:{}}});
      return json({ok:true,goals:[],entries:[],runs:[],presets:[],plan:[],requests:[],state:null});
    };
    writeStoredAppModelPreference({modelId:models[0].id,reasoningEffort:null});if(config.emptyDraft)writeStoredComposerDraftState(subject,workspace.id,config.emptyDraft,buildStudioChatComposerDraft({body:'',attachments:[],attachmentBatchId:'batch-empty',workspaceRevision:'2026-11-13T00:00:00Z',modelId:'',reasoningEffort:null,mode:'chat'}));
    const base={composerDraftStorageSubject:subject,workspaces:[workspace],selectedWorkspace:workspace,previewSession:null,workspaceModelPreference:null,selectedPath:null,intakeReport:null,agentLoopHistory:[],activityLedger:null,latestReviewCompare:null,latestReviewRunId:null,latestWorkspaceSnapshotId:null,setError:e=>window.__errors.push(e),children:()=>null};
    function App(){const[target,setTarget]=React.useState(null),[owner,setOwner]=React.useState(subject),[revision,setRevision]=React.useState(0);window.__openWorker=(id='worker-a')=>setTarget(id);window.__changeOwner=()=>setOwner({tenantId:'tenant-other',userId:'owner-other'});window.__revision=()=>setRevision(n=>n+1);React.useEffect(()=>{window.__ready=true},[]);const props={...base,composerDraftStorageSubject:owner,selectedWorkspace:{...workspace,updatedAt:'2026-11-13T00:00:0'+revision+'Z'}};if(config.mainTask)return <AgentChatContainer {...props} conversationId={config.mainTask} conversation={report(config.mainTask,true)}/>;return <><AgentChatContainer {...props} conversationId="coordinator" conversation={report('coordinator')}/>{target?<CodevalancheStudioProjectWorkerPanel {...props} target={{...owner,workspaceId:workspace.id,coordinatorConversationId:'coordinator',conversationId:target,title:target}} controls={null}/>:null}</>}
    createRoot(document.getElementById('root')).render(<TooltipProvider><App/></TooltipProvider>);
  ` })
}

const editorFor=(page: import('@playwright/test').Page,id:string)=>page.getByTestId('composer-'+id).locator('textarea[aria-haspopup=listbox]')

async function mount(t: Parameters<typeof openCodevalancheChromiumBundle>[0], config: Record<string, unknown> = {}) {
  const first = typeof config.mainTask === "string" ? config.mainTask : "coordinator"
  const script = await fixtureScript()
  const browser = await chromium.launch({headless:true});t.after(()=>browser.close())
  const page = await browser.newPage()
  await page.route('**/companions/*.png',route=>route.fulfill({contentType:'image/png',body:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=','base64')}))
  await page.addInitScript(value => { (window as any).__fixtureConfig=value }, config)
  const {errors} = await openCodevalancheChromiumBundle(t, script, {page,origin:'http://127.0.0.1:45117'})
  await page.waitForFunction(id => !!(window as any).__panels?.[id], first, { timeout: 10_000 })
  await page.waitForFunction(id => (window as any).__panels[id].chatModelsStatus !== "loading", first, { timeout: 10_000 })
  return {page,errors}
}

test("real project worker Container restores its own canonical Claude binding beside Terra", async t => {
  const {page,errors}=await mount(t)
  await editorFor(page,'coordinator').fill('Unsent coordinator draft')
  await page.evaluate(() => (window as any).__openWorker())
  await page.waitForFunction(() => !!(window as any).__panels?.["worker-a"], undefined, { timeout: 10_000 })
  await page.waitForFunction(() => !!(window as any).__panels['worker-a'].nativePermission, undefined, {timeout:10_000})
  assert.deepEqual(errors, [], "full Container mounts without runtime errors")
  const worker = await page.evaluate(() => { const p=(window as any).__panels['worker-a'];return {model:p.selectedChatModelId,permission:p.nativePermission,choice:p.selectedChatRunModelChoice} })
  await editorFor(page,'worker-a').fill('Worker-only follow-up')
  await page.getByTestId('composer-worker-a').locator('button[type=submit]').click()
  await page.waitForFunction(() => (window as any).__requests.some((r:any)=>r.url==='/api/codevalanche-desktop/agent/runs'&&r.method==='POST'), undefined, {timeout:10_000})
  const admission = await page.evaluate(() => (window as any).__requests.find((r:any)=>r.url==='/api/codevalanche-desktop/agent/runs'&&r.method==='POST').body)
  console.log(JSON.stringify({worker,admission}))
  assert.equal(worker.model, "claude:claude-sonnet-5-5")
  assert.equal(worker.permission?.contractId, "claude-code")
  assert.equal(worker.permission?.value, "bypassPermissions")
  assert.equal(await editorFor(page,'coordinator').inputValue(),'Unsent coordinator draft')
  assert.equal(admission.workspace.conversationId,'worker-a')
  assert.equal(admission.engine.selectedModelId,'claude:claude-sonnet-5-5')
  assert.deepEqual(admission.engine.modelChoice,{connectionId:'claude-fixture',driverId:'anthropic-cli',modelId:'claude-sonnet-5-5',harnessId:'claude-code'})
  assert.equal(admission.nativePermission.value,'bypassPermissions')
  assert.equal(await page.evaluate(()=>(window as any).__requests.some((r:any)=>r.url==='/api/codevalanche/studio-ui-state'&&r.method!=='GET'&&r.body?.lastModelPreference)),false,'opening a worker never changes the app last-model preference')
})

test("a late catalog repairs only the captured alias and keeps worker/coordinator drafts independent", async t => {
  const {page,errors}=await mount(t,{onlyTerra:true})
  await editorFor(page,'coordinator').fill('Coordinator remains here')
  await page.evaluate(()=>(window as any).__openWorker())
  const editor=editorFor(page,'worker-a')
  await editor.fill('Worker words before catalog')
  assert.equal(await page.evaluate(()=>(window as any).__panels['worker-a'].selectedChatRunModelChoice?.modelId),'claude-sonnet-5-5')
  await page.evaluate(()=>{const w=window as any;w.__revision();w.__setModels('all')})
  await page.waitForFunction(()=>(window as any).__panels['worker-a'].selectedChatModelId==='claude:claude-sonnet-5-5')
  assert.equal(await editor.inputValue(),'Worker words before catalog')
  assert.equal(await editorFor(page,'coordinator').inputValue(),'Coordinator remains here')
  assert.equal(await page.evaluate(()=>(window as any).__panels.coordinator.selectedChatModelId),'codex:gpt-6.1-terra')
  assert.deepEqual(errors,[])
})

for(const config of [{onlyTerra:true},{foreignAccount:true}])test("unavailable captured worker binding never falls through to Terra or another account "+JSON.stringify(config),async t=>{
  const {page,errors}=await mount(t,config)
  await page.evaluate(()=>(window as any).__openWorker())
  await editorFor(page,'worker-a').fill('Keep this intended binding')
  await page.evaluate(()=>(window as any).__openWorker('worker-b'))
  await editorFor(page,'worker-b').waitFor()
  await page.evaluate(()=>(window as any).__openWorker())
  await editorFor(page,'worker-a').waitFor()
  assert.equal(await editorFor(page,'worker-a').inputValue(),'Keep this intended binding','returning restores the same unresolved worker draft')
  const before=await page.evaluate(()=>(window as any).__panels['worker-a'].selectedChatRunModelChoice)
  assert.equal(before?.connectionId,'claude-fixture')
  assert.equal(before?.modelId,'claude-sonnet-5-5')
  const send=page.getByTestId('composer-worker-a').locator('button[type=submit]')
  // SOL-24n 0013: a Send that cannot go may stay pressable to say why; pressing it still sends nothing.
  if(await send.count()>0&&!(await send.isDisabled()))await send.click()
  await editorFor(page,'worker-a').press('Enter')
  await page.evaluate(()=>(window as any).__afterWorkerWork())
  assert.equal(await page.evaluate(()=>(window as any).__requests.filter((r:any)=>r.url==='/api/codevalanche-desktop/agent/runs'&&r.method==='POST').length),0)
  assert.equal(await editorFor(page,'worker-a').inputValue(),'Keep this intended binding')
  assert.deepEqual(errors,[])
})

test("Sonnet to Haiku to local restores each worker binding and a prior worker's unsent draft",async t=>{
  const {page,errors}=await mount(t)
  await page.evaluate(()=>(window as any).__openWorker())
  await editorFor(page,'worker-a').fill('A unsent')
  for(const [id,model,harness,permission] of [['worker-b','claude:claude-haiku-5-5','claude-code','bypassPermissions'],['worker-local','creator-local:lfm2.5:24b-a2b','codex',':danger-full-access']]){
    await page.evaluate(id=>(window as any).__openWorker(id),id)
    await editorFor(page,id).waitFor()
    await page.waitForFunction(({id,harness})=>(window as any).__panels[id].nativePermission?.contractId===harness,{id,harness})
    const state=await page.evaluate(id=>{const p=(window as any).__panels[id];return {model:p.selectedChatModelId,permission:p.nativePermission}},id)
    assert.equal(state.model,model);assert.equal(state.permission.value,permission)
    assert.equal(await editorFor(page,id).inputValue(),'')
  }
  await page.evaluate(()=>(window as any).__openWorker())
  assert.equal(await editorFor(page,'worker-a').inputValue(),'A unsent')
  assert.equal(await page.evaluate(()=>(window as any).__panels.coordinator.selectedChatModelId),'codex:gpt-6.1-terra')
  assert.deepEqual(errors,[])
})

test("an old report cannot replace a switched worker or its outbound Haiku authority",async t=>{
  const {page,errors}=await mount(t,{holdWorkerA:true})
  await page.evaluate(()=>(window as any).__openWorker())
  await page.waitForFunction(()=>(window as any).__heldReports.length>0)
  await page.evaluate(()=>(window as any).__openWorker('worker-b'))
  const editor=editorFor(page,'worker-b')
  await editor.fill('B own request')
  await page.evaluate(()=>(window as any).__releaseReports())
  await page.waitForFunction(()=>(window as any).__panels['worker-b'].nativePermission?.value==='bypassPermissions')
  assert.equal(await editorFor(page,'worker-a').count(),0)
  await page.getByTestId('composer-worker-b').locator('button[type=submit]').click()
  await page.waitForFunction(()=>(window as any).__requests.some((r:any)=>r.url==='/api/codevalanche-desktop/agent/runs'&&r.method==='POST'))
  const request=await page.evaluate(()=>(window as any).__requests.find((r:any)=>r.url==='/api/codevalanche-desktop/agent/runs'&&r.method==='POST').body)
  assert.equal(request.workspace.conversationId,'worker-b');assert.equal(request.engine.modelChoice.modelId,'claude-haiku-5-5')
  assert.equal(request.engine.modelChoice.connectionId,'claude-fixture');assert.equal(request.nativePermission.value,'bypassPermissions')
  assert.deepEqual(errors,[])
})

test("a superseded account catalog cannot authorize a worker against a different current account",async t=>{
  const {page,errors}=await mount(t)
  await page.evaluate(()=>(window as any).__openWorker())
  await editorFor(page,'worker-a').fill('My captured account only')
  await page.evaluate(()=>{const w=window as any;w.__holdNextModels=true;w.__setModels('all')})
  await page.waitForFunction(()=>(window as any).__heldModels.length>0)
  await page.evaluate(()=>(window as any).__setModels('foreign'))
  await page.waitForFunction(()=>(window as any).__panels['worker-a'].orderedChatModelOptions?.some((m:any)=>m.modelChoice?.connectionId==='foreign-account'))
  await page.evaluate(()=>(window as any).__releaseModels())
  await page.waitForTimeout(100)
  assert.equal(await page.evaluate(()=>(window as any).__panels['worker-a'].selectedChatRunModelChoice?.connectionId),'claude-fixture')
  assert.equal(await page.getByTestId('composer-worker-a').getByText('Choose an account, a model and an agent for this conversation, then send again.',{exact:true}).isVisible(),true)
  await editorFor(page,'worker-a').press('Enter')
  await page.evaluate(()=>(window as any).__panels['worker-a'].onRunAgentLoop({preventDefault(){}},null))
  await page.waitForTimeout(80)
  assert.equal(await page.evaluate(()=>(window as any).__panels['worker-a'].selectedChatRunModelChoice.connectionId),'claude-fixture')
  assert.equal(await page.evaluate(()=>(window as any).__requests.filter((r:any)=>r.url==='/api/codevalanche-desktop/agent/runs'&&r.method==='POST').length),0)
  assert.deepEqual(errors,[])
})

test("changing the signed-in draft subject never restores the previous owner's worker words",async t=>{
  const {page,errors}=await mount(t)
  await page.evaluate(()=>(window as any).__openWorker())
  await editorFor(page,'worker-a').fill('Private first owner draft')
  await page.evaluate(()=>(window as any).__changeOwner())
  await page.waitForFunction(()=>(document.querySelector('[data-testid="composer-worker-a"] textarea[aria-haspopup="listbox"]') as HTMLTextAreaElement)?.value==='')
  assert.equal(await editorFor(page,'worker-a').inputValue(),'')
  assert.equal(await page.evaluate(()=>(window as any).__panels['worker-a'].selectedChatRunModelChoice.connectionId),'claude-fixture')
  assert.deepEqual(errors,[])
})

// d20 probe on 1.1.76.5 (27 Nov): an agent's conversation opened in the main pane
// after its turn showed "Select model" and "Choose an account, a model and an
// agent...": a draft saved without any model hid the model the agent ran with.
test("a task opened in the main pane after its turn keeps the model it ran with over an empty saved draft", async t => {
  const {page,errors}=await mount(t,{mainTask:'worker-b',emptyDraft:'worker-b'})
  await page.evaluate(()=>(window as any).__afterWorkerWork())
  const state=await page.evaluate(()=>{const p=(window as any).__panels['worker-b'];return {model:p.selectedChatModelId,choice:p.selectedChatRunModelChoice}})
  assert.equal(state.model,'claude:claude-haiku-5-5')
  assert.deepEqual(state.choice,{connectionId:'claude-fixture',driverId:'anthropic-cli',modelId:'claude-haiku-5-5',harnessId:'claude-code'})
  assert.equal(await page.getByText('Choose an account, a model and an agent for this conversation, then send again.',{exact:true}).count(),0)
  assert.deepEqual(errors,[])
})
