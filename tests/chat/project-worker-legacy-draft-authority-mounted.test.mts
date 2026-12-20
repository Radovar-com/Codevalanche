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
  return buildCodevalancheChromiumBundle({ sourceRevision: process.env.CODEVALANCHE_WORKER_LEGACY_DRAFT_BASELINE, stubsBySpec: {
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
    import{AgentChatContainer}from'@/app/studio/_components/containers/AgentChatContainer';
    import{CodevalancheStudioProjectWorkerPanel}from'@/app/studio/_components/CodevalancheStudioProjectWorkerPanel';
    import{TooltipProvider}from'@/components/ui/tooltip';
    import{writeStoredAppModelPreference,getComposerDraftStorageKey,buildStudioChatComposerDraft}from'@/app/studio/_components/containers/studioComposerDraftStorage';
    window.codevalancheDesktop={enabled:true,source:'local-sidecar',platform:'windows'};
    window.__panels={};window.__requests=[];window.__errors=[];
    const config=window.__fixtureConfig??{},subject={tenantId:'tenant-fixture',userId:'owner-fixture'};
    const workspace={id:'workspace-fixture',tenantId:subject.tenantId,ownerId:subject.userId,name:'Fixture',rootDir:'C:/isolated/fixture',slug:'fixture',templateId:'general_code_project',createdAt:'2026-11-13T00:00:00Z',updatedAt:'2026-11-13T00:00:00Z',gitInitialized:false,latestCommitSha:null,projectContextId:null};
    const terra={connectionId:'codex-fixture',driverId:'codex',modelId:'gpt-6.1-terra',harnessId:'codex'};
    const sonnet={connectionId:'claude-fixture',driverId:'anthropic-cli',modelId:'claude-sonnet-5-5',harnessId:'claude-code'};
    const haiku={...sonnet,modelId:'claude-haiku-5-5'};
    const local={connectionId:'local-fixture',driverId:'creator-local',modelId:'lfm2.5:24b-a2b',harnessId:'codex'};const gemma={...local,modelId:'gemma4:26b-a4b'};
    const row=(id,label,choice)=>({id,label,provider:choice.driverId,providerId:choice.driverId,providerStatus:'ready',isDefault:id.startsWith('codex:'),modelChoice:choice,...(choice.driverId==='codex'?{reasoningEfforts:['low','medium','high'],defaultReasoningEffort:'medium'}:{}),harnessAvailability:[{harnessId:choice.harnessId,executable:true,reason:null}]});
    const allModels=[row('codex:gpt-6.1-terra','GPT 6.1 Terra',terra),row('claude:claude-sonnet-5-5','Claude Sonnet 5.5',sonnet),row('claude:claude-haiku-5-5','Claude Haiku 5.5',haiku),row('creator-local:lfm2.5:24b-a2b','LFM2.5',local),row('creator-local:gemma4:26b-a4b','Gemma4',gemma)];
    let models=config.onlyTerra?allModels.slice(0,1):config.foreignAccount?allModels.map(m=>m.modelChoice.driverId==='anthropic-cli'?{...m,modelChoice:{...m.modelChoice,connectionId:'foreign-account'}}:m):allModels;
    const report=(id,worker=false)=>{const choice=id==='worker-terra'?terra:id==='worker-b'?haiku:id==='worker-local'?local:sonnet;const effort=id==='worker-terra'?config.terraEffort??null:null;return {workspaceId:workspace.id,workspaceName:'Fixture',entries:[],entryTotal:0,promptPresets:[],generatedAt:'2026-11-13T00:00:00Z',modelId:worker?choice.driverId+':'+choice.modelId:'codex:gpt-6.1-terra',modelPreference:worker?{modelChoice:choice,reasoningEffort:effort}:null,reasoningEffort:effort,permissionMode:worker?(choice.harnessId==='claude-code'?'bypassPermissions':':danger-full-access'):null,goals:[]}};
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
    writeStoredAppModelPreference({modelId:models[0].id,reasoningEffort:null});
    if(config.legacyDraft){const seed=buildStudioChatComposerDraft({modelId:config.legacyDraft.modelId,reasoningEffort:config.legacyDraft.reasoningEffort??null,body:config.legacyDraft.body??'',references:config.legacyDraft.references??[],attachments:config.legacyDraft.attachments??[],attachmentBatchId:'persisted-empty-batch',workspaceRevision:'commit:none|updated:2026-11-13T00:00:00Z',mode:'chat'});window.__seedDraft=seed;window.__readSeedDraft=()=>{const key=getComposerDraftStorageKey(subject,workspace.id,config.legacyDraft.workerId);return JSON.parse(globalThis[Symbol.for('codevalanche.studio.composer-draft-memory')]?.get(key)??sessionStorage.getItem(key));};sessionStorage.setItem(getComposerDraftStorageKey(subject,workspace.id,config.legacyDraft.workerId),JSON.stringify({...seed,selectionVersion:config.legacyDraft.selectionVersion,updatedAt:config.legacyDraft.updatedAt,modelChoice:config.legacyDraft.modelChoice}));}

    const base={composerDraftStorageSubject:subject,workspaces:[workspace],selectedWorkspace:workspace,previewSession:null,workspaceModelPreference:null,selectedPath:null,intakeReport:null,agentLoopHistory:[],activityLedger:null,latestReviewCompare:null,latestReviewRunId:null,latestWorkspaceSnapshotId:null,setError:e=>window.__errors.push(e),children:()=>null};
    function App(){const[target,setTarget]=React.useState(null),[owner,setOwner]=React.useState(subject),[revision,setRevision]=React.useState(0);window.__openWorker=(id='worker-a')=>setTarget(id);window.__changeOwner=()=>setOwner({tenantId:'tenant-other',userId:'owner-other'});window.__revision=()=>setRevision(n=>n+1);React.useEffect(()=>{window.__ready=true},[]);const props={...base,composerDraftStorageSubject:owner,selectedWorkspace:{...workspace,updatedAt:'2026-11-13T00:00:0'+revision+'Z'}};return <><AgentChatContainer {...props} conversationId="coordinator" conversation={report('coordinator')}/>{target?<CodevalancheStudioProjectWorkerPanel {...props} target={{...owner,workspaceId:workspace.id,coordinatorConversationId:'coordinator',conversationId:target,title:target}} controls={null}/>:null}</>}
    createRoot(document.getElementById('root')).render(<TooltipProvider><App/></TooltipProvider>);
  ` })
}

const editorFor=(page: import('@playwright/test').Page,id:string)=>page.getByTestId('composer-'+id).locator('textarea[aria-haspopup=listbox]')

async function mount(t: Parameters<typeof openCodevalancheChromiumBundle>[0], config = {}) {
  const script = await fixtureScript()
  const browser = await chromium.launch({headless:true});t.after(()=>browser.close())
  const page = await browser.newPage()
  await page.route('**/companions/*.png',route=>route.fulfill({contentType:'image/png',body:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=','base64')}))
  await page.addInitScript(value => { (window as any).__fixtureConfig=value }, config)
  const {errors} = await openCodevalancheChromiumBundle(t, script, {page,origin:'http://127.0.0.1:45117'})
  await page.waitForFunction(() => !!(window as any).__panels?.coordinator, undefined, { timeout: 10_000 })
  await page.waitForFunction(() => (window as any).__panels.coordinator.chatModelsStatus !== "loading", undefined, { timeout: 10_000 })
  return {page,errors}
}

for(const c of [
 {workerId:'worker-b',modelId:'creator-local:gemma4:26b-a4b',updatedAt:'2026-11-13T01:33:10.385Z',expected:'claude-haiku-5-5'},
 {workerId:'worker-a',modelId:'codex:gpt-6.1-terra',reasoningEffort:'low',updatedAt:'2026-11-13T00:30:04.913Z',expected:'claude-sonnet-5-5'},
 {workerId:'worker-terra',modelId:'creator-local:lfm2.5:24b-a2b',reasoningEffort:'low',updatedAt:'2026-11-12T21:00:00Z',expected:'gpt-6.1-terra',expectedId:'codex:gpt-6.1-terra',harness:'codex',permission:':danger-full-access',terraEffort:'high'},
])test('the actual installed empty modelId-only draft cannot replace captured '+c.expected,async t=>{
 const {page,errors}=await mount(t,{legacyDraft:c,terraEffort:c.terraEffort})
 await editorFor(page,'coordinator').fill('Coordinator own unsent draft')
 await page.evaluate(id=>(window as any).__openWorker(id),c.workerId)
 await editorFor(page,c.workerId).waitFor()
 await page.waitForFunction(id=>{const p=(window as any).__panels[id];return !!p.nativePermission&&p.orderedChatModelOptions?.length>0&&!!p.selectedChatModelId},c.workerId)
 await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
 const selected=await page.evaluate(id=>{const p=(window as any).__panels[id];return {model:p.selectedChatModelId,choice:p.selectedChatRunModelChoice,permission:p.nativePermission}},c.workerId)
 assert.equal(selected.model,c.expectedId??'claude:'+c.expected,JSON.stringify(selected))
 assert.equal(selected.choice?.modelId,c.expected,JSON.stringify(selected))
 assert.equal(selected.permission?.contractId,c.harness??'claude-code')
 assert.equal(selected.permission?.value,c.permission??'bypassPermissions')
 await editorFor(page,c.workerId).fill('A worker-only owner request')
 await page.getByTestId('composer-'+c.workerId).locator('button[type=submit]').click()
 await page.waitForFunction(()=>(window as any).__requests.some((r:any)=>r.url==='/api/codevalanche-desktop/agent/runs'&&r.method==='POST'))
 const body=await page.evaluate(()=>(window as any).__requests.find((r:any)=>r.url==='/api/codevalanche-desktop/agent/runs'&&r.method==='POST').body)
 assert.equal(body.workspace.conversationId,c.workerId);assert.equal(body.engine.modelChoice.modelId,c.expected);assert.equal(body.nativePermission.value,c.permission??'bypassPermissions')
 if(c.terraEffort)assert.equal(await page.evaluate(()=>(window as any).__readSeedDraft().reasoningEffort),c.terraEffort)
 assert.equal(await editorFor(page,'coordinator').inputValue(),'Coordinator own unsent draft')
 assert.deepEqual(errors,[])
})

test('repairing an unbound worker choice preserves nonempty content, references, uploaded attachments and identity',async t=>{
 const draft={workerId:'worker-a',modelId:'creator-local:gemma4:26b-a4b',updatedAt:'2026-11-13T01:33:10.385Z',body:'Owner words that must remain',references:['file:README.md'],attachments:[{id:'uploaded-1',localId:'local-1',batchId:'batch-1',fileName:'facts.txt',mimeType:'text/plain',kind:'document',sizeBytes:4,status:'ready'}]}
 const {page,errors}=await mount(t,{legacyDraft:draft})
 await page.evaluate(()=>(window as any).__openWorker())
 await page.waitForFunction(()=>(window as any).__panels['worker-a']?.selectedChatRunModelChoice?.modelId==='claude-sonnet-5-5')
 assert.equal(await editorFor(page,'worker-a').inputValue(),draft.body)
 const saved=await page.evaluate(()=>({old:(window as any).__seedDraft,now:(window as any).__readSeedDraft()}))
 assert.equal(saved.now.id,saved.old.id);assert.equal(saved.now.createdAt,saved.old.createdAt)
 assert.equal(saved.now.body,draft.body);assert.deepEqual(saved.now.references,draft.references)
 assert.equal(saved.now.attachments[0].id,'uploaded-1');assert.equal(saved.now.attachments[0].localId,'local-1')
 assert.equal(saved.now.modelChoice.modelId,'claude-sonnet-5-5')
 assert.deepEqual(errors,[])
})

test('a newer explicitly bound worker choice remains the owner selection',async t=>{
 const choice={connectionId:'codex-fixture',driverId:'codex',modelId:'gpt-6.1-terra',harnessId:'codex'}
 const {page,errors}=await mount(t,{legacyDraft:{workerId:'worker-a',modelId:'codex:gpt-6.1-terra',modelChoice:choice,selectionVersion:2,updatedAt:'2026-11-13T03:00:00Z',body:'Explicit owner selection'}})
 await page.evaluate(()=>(window as any).__openWorker())
 await page.waitForFunction(()=>(window as any).__panels['worker-a']?.selectedChatRunModelChoice?.connectionId==='codex-fixture')
 assert.equal(await editorFor(page,'worker-a').inputValue(),'Explicit owner selection')
 assert.equal(await page.evaluate(()=>(window as any).__panels['worker-a'].selectedChatModelId),'codex:gpt-6.1-terra')
 assert.deepEqual(await page.evaluate(()=>(window as any).__panels['worker-a'].selectedChatRunModelChoice),choice)
 assert.deepEqual(errors,[])
})

test('ordinary conversation modelId-only drafts retain their existing restoration rule',async t=>{
 const {page,errors}=await mount(t,{legacyDraft:{workerId:'coordinator',modelId:'creator-local:gemma4:26b-a4b',updatedAt:'2026-11-13T01:33:10.385Z',body:'Ordinary existing draft'}})
 await page.waitForFunction(()=>(window as any).__panels.coordinator?.selectedChatModelId==='creator-local:gemma4:26b-a4b')
 assert.equal(await editorFor(page,'coordinator').inputValue(),'Ordinary existing draft')
 assert.deepEqual(errors,[])
})

test('legacy worker repair waits for its captured account through cold, foreign and late catalogs',async t=>{
 const {page,errors}=await mount(t,{onlyTerra:true,legacyDraft:{workerId:'worker-a',modelId:'creator-local:gemma4:26b-a4b',updatedAt:'2026-11-13T01:33:10.385Z',body:'Keep this intended account'}})
 await page.evaluate(()=>(window as any).__openWorker())
 await page.waitForFunction(()=>(window as any).__panels['worker-a']?.selectedChatRunModelChoice?.modelId==='claude-sonnet-5-5')
 assert.equal(await editorFor(page,'worker-a').inputValue(),'Keep this intended account')
 await page.evaluate(()=>{const w=window as any;w.__holdNextModels=true;w.__setModels('all')})
 await page.waitForFunction(()=>(window as any).__heldModels.length>0)
 await page.evaluate(()=>(window as any).__setModels('foreign'))
 await page.waitForFunction(()=>(window as any).__panels['worker-a'].orderedChatModelOptions?.some((m:any)=>m.modelChoice?.connectionId==='foreign-account'))
 await page.evaluate(()=>(window as any).__releaseModels())
 await editorFor(page,'worker-a').press('Enter')
 await page.evaluate(()=>(window as any).__panels['worker-a'].onRunAgentLoop({preventDefault(){}},null))
 assert.equal(await page.evaluate(()=>(window as any).__requests.filter((r:any)=>r.url==='/api/codevalanche-desktop/agent/runs'&&r.method==='POST').length),0)
 assert.equal(await page.evaluate(()=>(window as any).__panels['worker-a'].selectedChatRunModelChoice.connectionId),'claude-fixture')
 await page.evaluate(()=>(window as any).__setModels('all'))
 await page.waitForFunction(()=>(window as any).__panels['worker-a'].selectedChatModelId==='claude:claude-sonnet-5-5')
 assert.equal(await editorFor(page,'worker-a').inputValue(),'Keep this intended account')
 assert.deepEqual(errors,[])
})
