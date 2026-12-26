import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// The real worker panel mounts the real AgentChatContainer. Only visual leaves
// are probes; model restore, discovery, permissions, drafts and Send are real.
const empty = "module.exports=new Proxy({__esModule:true},{get:(o,k)=>k in o?o[k]:()=>null});"
const panelProbe = `const R=require('react');const Real=require('@/app/studio/_components/CodevalancheStudioChatPanel.tsx').CodevalancheStudioChatPanel;exports.CodevalancheStudioChatPanel=p=>{
  window.__panels[p.conversationId]=p;R.useEffect(()=>{window.__mounts[p.conversationId]=(window.__mounts[p.conversationId]||0)+1},[]);
  return R.createElement('section',{'data-testid':'composer-'+p.conversationId},R.createElement(Real,p))};`

async function fixtureScript(stubs: Record<string, string> = {}) {
  return buildCodevalancheChromiumBundle({ sourceRevision: process.env.CODEVALANCHE_WORKER_REFRESH_BASELINE, stubsBySpec: {
    "next/navigation": "exports.useRouter=()=>({push(){},refresh(){},replace(){}});exports.useSearchParams=()=>new URLSearchParams();exports.usePathname=()=>'/studio';",
    "next/link": "const R=require('react');module.exports=p=>R.createElement('a',p,p.children);",
    "next/image": "const R=require('react');module.exports=p=>R.createElement('img',p);",
    "lucide-react": CODEVALANCHE_ICON_STUB,
    "@/app/studio/_components/CodevalancheStudioChatPanel": panelProbe,
  }, stubsByModule: {
    "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB + "\ntranslator.has=key=>key in COPY;",
    "app/studio/_components/CodevalancheStudioPromptTimeline": empty,
    "app/studio/_components/CodevalancheStudioComposerAnnotationChips": empty,
    "app/studio/_components/CodevalancheStudioComposerFigmaChip": empty,
    "app/studio/_components/CodevalancheAgentHandoff": empty,
    "app/studio/_components/CodevalancheStudioPaneChrome": "const R=require('react');exports.CodevalancheStudioPaneHeader=p=>R.createElement('header',null,p.children,p.controls);",
    ...stubs,
  }, entry: `
    import React from 'react';import{createRoot}from'react-dom/client';
    import { unstable_IdlePriority, unstable_scheduleCallback } from 'scheduler';
    window.__afterWorkerWork=()=>new Promise(resolve=>unstable_scheduleCallback(unstable_IdlePriority,resolve));
    import{AgentChatContainer}from'@/app/studio/_components/containers/AgentChatContainer';
    import{CodevalancheStudioProjectWorkerPanel}from'@/app/studio/_components/CodevalancheStudioProjectWorkerPanel';
    import{TooltipProvider}from'@/components/ui/tooltip';
    import{CodevalancheStudioCoordinatorContext}from'@/app/studio/_components/codevalancheStudioCoordinatorContext';
    import{replayCodevalancheAgentRunState as replay}from'@/lib/agent/codevalancheAgentRunStateReducer';
    import{writeStoredAppModelPreference}from'@/app/studio/_components/containers/studioComposerDraftStorage';
    import{getCodevalancheSessionSnapshot,refreshCodevalancheSession}from'@/lib/codevalanche/session/codevalancheSessionStore';
    window.codevalancheDesktop={enabled:true,source:'local-sidecar',platform:'windows'};
    window.__panels={};window.__requests=[];window.__errors=[];window.__mounts={};
    const config=window.__fixtureConfig??{},subject={tenantId:'tenant-fixture',userId:'owner-fixture'};
    const workspace={id:'workspace-fixture',tenantId:subject.tenantId,ownerId:subject.userId,name:'Fixture',rootDir:'C:/isolated/fixture',slug:'fixture',templateId:'general_code_project',createdAt:'2026-11-13T00:00:00Z',updatedAt:'2026-11-13T00:00:00Z',gitInitialized:false,latestCommitSha:null,projectContextId:null};
    const terra={connectionId:'codex-fixture',driverId:'codex',modelId:'gpt-6.1-terra',harnessId:'codex'};
    const sonnet={connectionId:'claude-fixture',driverId:'anthropic-cli',modelId:'claude-sonnet-5-5',harnessId:'claude-code'};
    const haiku={...sonnet,modelId:'claude-haiku-5-5'};
    const local={connectionId:'local-fixture',driverId:'creator-local',modelId:'lfm2.5:24b-a2b',harnessId:'codex'};
    const row=(id,label,choice)=>({id,label,provider:choice.driverId,providerId:choice.driverId,providerStatus:'ready',isDefault:id.startsWith('codex:'),modelChoice:choice,harnessAvailability:[{harnessId:choice.harnessId,executable:true,reason:null}]});
    const allModels=[row('codex:gpt-6.1-terra','GPT 6.1 Terra',terra),row('claude:claude-sonnet-5-5','Claude Sonnet 5.5',sonnet),row('claude:claude-haiku-5-5','Claude Haiku 5.5',haiku),row('creator-local:lfm2.5:24b-a2b','LFM2.5',local)];
    let models=config.onlyTerra?allModels.slice(0,1):config.foreignAccount?allModels.map(m=>m.modelChoice.driverId==='anthropic-cli'?{...m,modelChoice:{...m.modelChoice,connectionId:'foreign-account'}}:m):allModels;
    let stage='old',taskRevision=1,heldReport=null;
    let contextSubject=subject;
    const contextRunId=owner=>owner.userId===subject.userId?'run-context-a':'run-context-b';
    function contextEvents(runId) {
      const first=runId==='run-context-a', connectionId=(first?'a':'b').repeat(32);
      const record=(seq,kind,payload)=>({...event(seq,kind,payload),runId});
      const tool={toolCallId:'context',capabilityId:'external_agent.run',providerId:'external-agent'};
      return [
        record(1,'run.started',{actor:{id:contextSubject.userId,kind:'local_user'},workspace:{id:workspace.id,rootRef:'local:'+workspace.rootDir,conversationId:'coordinator'},engine:{selectedModelId:'codex:gpt-6.1-terra',modelChoice:{...terra,connectionId},source:'manual'},goal:null,permissionMode:'ask',permissionSnapshot:[],fullAccessAuthority:null,retryOfRunId:null,parentRunId:null,correlationId:'context-authority'}),
        record(2,'tool.requested',{...tool,input:{prompt:'Measure the context.'},cancelPolicy:'boundary_only'}),
        record(3,'tool.started',tool),
        record(4,'tool.stdout',{...tool,chunk:JSON.stringify({schema:'codevalanche.harness_semantic_event.v1',harnessId:'codex',eventType:'thread/tokenUsage/updated',raw:{type:'thread/tokenUsage/updated',tokenUsage:{last:{totalTokens:first?42000:91000},modelContextWindowTokens:first?200000:400000}},presentation:{kind:'generic',component:'generic_event',label:'usage'},links:[]})}),
        record(5,'tool.resolved',{...tool,output:{exitCode:0}}),
        record(6,'run.finished',{reason:'completed'}),
      ];
    }
    const entry=(id,role,body,runId)=>({id,kind:role==='assistant'?'agent':'user',title:role==='assistant'?'Assistant':'Owner',body,relatedId:runId,status:'success',changedPaths:[],changedFiles:[],changedFileDiffs:[],createdAt:'2026-11-13T02:00:00Z'});
    const oldEntries=[entry('old-user','user','Original task','run-old'),entry('old-answer','assistant','Original completed answer','run-old')];
    const report=(id,worker=false)=>{const choice=id==='worker-b'?haiku:sonnet;const entries=!worker?[]:stage==='old'?oldEntries:[...oldEntries,entry('new-task','user','From Coordinator: inspect the second change','run-new'),...(stage==='finished'?[entry('new-answer','assistant','New external final answer','run-new')]:[])];return {workspaceId:workspace.id,workspaceName:'Fixture',entries,entryTotal:entries.length,promptPresets:[],generatedAt:'2026-11-13T02:00:'+String(taskRevision).padStart(2,'0')+'Z',modelId:worker?choice.driverId+':'+choice.modelId:'codex:gpt-6.1-terra',modelPreference:worker?{modelChoice:choice,reasoningEffort:null}:null,permissionMode:worker?'bypassPermissions':null,goals:[]}};
    const event=(seq,kind,payload)=>({v:1,runId:'run-new',seq,ts:'2026-11-13T02:00:01Z',kind,payloadV:1,payload});
    const journal=()=>{const tool={toolCallId:'external',capabilityId:'external_agent.run',providerId:'external-agent'};return [event(1,'run.started',{actor:{id:'owner',kind:'local_user'},workspace:{id:workspace.id,rootRef:'local:C:/isolated/fixture',conversationId:'worker-a'},engine:{selectedModelId:'anthropic-cli:claude-sonnet-5-5',modelChoice:sonnet,source:'manual'},goal:null,permissionMode:'ask',permissionSnapshot:[],fullAccessAuthority:null,retryOfRunId:null,parentRunId:null,correlationId:'fixture'}),event(2,'tool.requested',{...tool,input:{prompt:'Inspect second change.'},cancelPolicy:'boundary_only'}),event(3,'tool.started',tool),event(4,'tool.stdout',{...tool,chunk:JSON.stringify({format:'codevalanche.assistant_delta.v1',itemId:'message',text:'Inspecting the new external change.',done:false})}),...(stage==='finished'?[event(5,'tool.resolved',{...tool,output:{assistantMessage:'New external final answer',worktreePath:'C:/isolated/fixture',exitCode:0,diffArtifact:{artifactId:'diff',format:'unified_diff',content:''}}}),event(6,'run.finished',{reason:'completed'})]:[])];};
    window.__heldReports=[];window.__heldModels=[];window.__releaseModels=()=>{for(const done of window.__heldModels.splice(0))done()};window.__setModels=mode=>{models=mode==='all'?allModels:mode==='terra'?allModels.slice(0,1):allModels.map(m=>m.modelChoice.driverId==='anthropic-cli'?{...m,modelChoice:{...m.modelChoice,connectionId:'foreign-account'}}:m);window.dispatchEvent(new Event('codevalanche-desktop-provider-runtime-changed'))};
    window.__releaseReports=()=>{for(const done of window.__heldReports.splice(0))done()};
    window.fetch=async(url,init={})=>{
      url=String(url);const u=new URL(url,location.href),method=init.method||'GET';let body=null;try{body=JSON.parse(init.body)}catch{}
      window.__requests.push({url,method,body});
      const json=x=>new Response(JSON.stringify(x),{headers:{'content-type':'application/json'}});
      if(config.contextAuthority&&u.pathname==='/api/codevalanche/auth/session')return json({ok:true,session:contextSubject});
      if(config.contextAuthority&&u.pathname.endsWith('/events')&&u.pathname.includes('/agent/runs/run-context-')){
        const runId=u.pathname.split('/').at(-2);
        if(runId!==contextRunId(contextSubject))return json({ok:false,error:'fixture_wrong_context_scope'});
        const events=contextEvents(runId);
        const snapshot=()=>json({ok:true,runId,state:replay(events),events:events.filter(e=>e.seq>Number(u.searchParams.get('afterSeq')||0))});
        if(runId==='run-context-b')return new Promise(resolve=>{window.__releaseContextReport=()=>resolve(snapshot())});
        return snapshot();
      }
      if(u.pathname==='/api/codevalanche-desktop/models'){const answer={ok:true,models:structuredClone(models),defaultModelId:models[0].id,connections:[],configuredConnectionInventory:{entries:[]}};if(window.__holdNextModels){window.__holdNextModels=false;return new Promise(resolve=>window.__heldModels.push(()=>resolve(json(answer))))}return json(answer)}
      if(u.pathname==='/api/codevalanche-desktop/permissions'){
        const h=u.searchParams.get('harnessId');const profile=(id,native)=>({id,label:id,description:id,allowed:true,native});
        return json({ok:true,harnessId:h,providerSupported:true,profiles:h==='claude-code'?[profile('default',{permissionMode:'default'}),profile('bypassPermissions',{permissionMode:'bypassPermissions'})]:[profile(':read-only',{permissions:':read-only'}),profile(':danger-full-access',{permissions:':danger-full-access'})]});
      }
      const workerReport=u.pathname.match(/conversations\\/(worker-[^/]+)\\/report$/);
      if(workerReport){const answer={ok:true,report:report(workerReport[1],true),agentLoopHistory:[]};if((config.holdWorkerA||window.__holdNextWorkerReport)&&workerReport[1]==='worker-a'){window.__holdNextWorkerReport=false;return new Promise(resolve=>window.__heldReports.push(()=>resolve(json(answer))))};return json(answer)}
      if(u.pathname==='/api/codevalanche-desktop/agent/runs'&&method==='POST')return json({ok:false,error:'fixture_stop_after_observed_admission'});
      if(u.pathname==='/api/codevalanche-desktop/agent/runs')return json({ok:true,runs:stage==='old'?[]:[{runId:'run-new',workspaceId:workspace.id,conversationId:'worker-a',status:stage==='finished'?'finished':'running_external_agent',lastSeq:stage==='finished'?6:4,lastTs:'2026-11-13T02:00:01Z'}]});
      if(u.pathname.endsWith('/harness-turn'))return json({ok:true,kept:false,running:false,runId:null});
      if(u.pathname.includes('/agent/runs/run-new/events')&&!u.pathname.endsWith('/stream')){const events=journal();return json({ok:true,runId:'run-new',state:replay(events),events:events.filter(e=>e.seq>Number(u.searchParams.get('afterSeq')||0))})}
      if(u.pathname.endsWith('/agent/runs/run-new/control'))return json({ok:true,runId:'run-new',control:{status:stage==='finished'?'finished':'running',headSeq:stage==='finished'?6:4}});
      if(u.pathname.endsWith('/stream'))return new Response(new ReadableStream({start(){}}),{headers:{'Content-Type':'text/event-stream'}});
      if(u.pathname.endsWith('/studio-ui-state'))return json({ok:true,state:{version:1,lastModelPreference:{modelId:models[0].id,reasoningEffort:null},workspaces:{},composerDrafts:{}}});
      return json({ok:true,goals:[],entries:[],runs:[],presets:[],plan:[],requests:[],state:null});
    };
    writeStoredAppModelPreference({modelId:models[0].id,reasoningEffort:null});
    const base={composerDraftStorageSubject:subject,workspaces:[workspace],selectedWorkspace:workspace,previewSession:null,workspaceModelPreference:null,selectedPath:null,intakeReport:null,agentLoopHistory:[],activityLedger:null,latestReviewCompare:null,latestReviewRunId:null,latestWorkspaceSnapshotId:null,setError:e=>window.__errors.push(e),children:()=>null};
    function App(){const[target,setTarget]=React.useState(null),[owner,setOwner]=React.useState(subject),[revision,setRevision]=React.useState(0),[context,setContext]=React.useState({});window.__context=value=>setContext(value);window.__openWorker=(id='worker-a')=>setTarget(id);window.__changeOwner=()=>setOwner({tenantId:'tenant-other',userId:'owner-other'});window.__rotateContextOwner=async()=>{contextSubject={...subject,userId:'owner-other'};await refreshCodevalancheSession();setOwner(contextSubject)};window.__contextActor=()=>getCodevalancheSessionSnapshot().session?.userId;window.__revision=()=>setRevision(n=>n+1);window.__advance=(next)=>{stage=next;taskRevision++;setRevision(n=>n+1)};window.__progress=()=>{taskRevision++;setRevision(n=>n+1)};React.useEffect(()=>{window.__ready=true},[]);const props={...base,composerDraftStorageSubject:owner,selectedWorkspace:{...workspace,updatedAt:'2026-11-13T00:00:0'+revision+'Z'}};const coordinator={workspaceId:workspace.id,conversationId:'coordinator',workspaceName:'Fixture',overview:{coordinatorConversationId:'coordinator',lifecycle:'active',threads:[],tasks:[{assignmentId:'agent-a',conversationId:'worker-a',taskRevision,assignmentRevision:taskRevision,state:stage==='running'?'working':'done',nativeWorking:stage==='running'}]},refresh(){},openThread(){},requestModelPicker(){},modelPickerOpened(){},onSettings(){},onOpenFile(){}};return <CodevalancheStudioCoordinatorContext.Provider value={{...coordinator,...context}}><AgentChatContainer {...props} conversationId="coordinator" conversation={report('coordinator')} requestedNativeRunId={config.contextAuthority?contextRunId(owner):null}/>{target?<CodevalancheStudioProjectWorkerPanel {...props} target={{...owner,workspaceId:workspace.id,coordinatorConversationId:'coordinator',conversationId:target,title:target}} controls={null}/>:null}</CodevalancheStudioCoordinatorContext.Provider>}
    const mount=()=>createRoot(document.getElementById('root')).render(<TooltipProvider><App/></TooltipProvider>);
    if(config.contextAuthority)void refreshCodevalancheSession().then(mount);else mount();
  ` })
}

const editorFor=(page: import('@playwright/test').Page,id:string)=>page.getByTestId('composer-'+id).locator('textarea[aria-haspopup=listbox]')

async function mount(t: Parameters<typeof openCodevalancheChromiumBundle>[0], config = {}, script?: string) {
  script ??= await fixtureScript()
  const browser = await chromium.launch({headless:true});t.after(()=>browser.close())
  const page = await browser.newPage()
  await page.route('**/companions/*.png',route=>route.fulfill({contentType:'image/png',body:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=','base64')}))
  await page.addInitScript(value => { (window as any).__fixtureConfig=value }, config)
  const {errors} = await openCodevalancheChromiumBundle(t, script, {page,origin:'http://127.0.0.1:45117'})
  await page.waitForFunction(() => !!(window as any).__panels?.coordinator, undefined, { timeout: 10_000 })
  await page.waitForFunction(() => (window as any).__panels.coordinator.chatModelsStatus !== "loading", undefined, { timeout: 10_000 })
  return {page,errors}
}

test("an idle mounted real worker follows an external run and its final answer without losing either draft",async t=>{
  const {page,errors}=await mount(t)
  await editorFor(page,'coordinator').fill('Coordinator unsent draft')
  await page.evaluate(()=>(window as any).__openWorker())
  await editorFor(page,'worker-a').fill('Worker unsent draft',{timeout:5000}).catch(async()=>assert.fail(JSON.stringify({errors,debug:await page.evaluate(()=>({text:document.body.innerText.slice(0,1500),report:(window as any).__panels['worker-a']?.conversation}))})))
  await page.getByTestId('composer-worker-a').getByText('Original completed answer',{exact:true}).waitFor({timeout:5000})
  const before=await page.evaluate(()=>(window as any).__requests.filter((r:any)=>r.url.includes('/worker-a/report')).length)
  await page.evaluate(()=>(window as any).__advance('running'))
  await page.waitForFunction(()=>(window as any).__panels['worker-a'].isRunningAgent===true,undefined,{timeout:4000}).catch(async()=>assert.fail(JSON.stringify(await page.evaluate(()=>({projection:(window as any).__panels['worker-a'].desktopAgentProjection,requests:(window as any).__requests.slice(-12)})))))
  await page.getByTestId('composer-worker-a').getByText('From Coordinator: inspect the second change',{exact:true}).waitFor()
  const afterStart=await page.evaluate(()=>(window as any).__requests.filter((r:any)=>r.url.includes('/worker-a/report')).length)
  const histories=await page.evaluate(()=>(window as any).__requests.filter((r:any)=>r.url.startsWith('/api/codevalanche-desktop/agent/runs?')).length)
  assert.ok(afterStart>before,'native lifecycle invalidates the mounted report')
  await page.evaluate(()=>{for(let i=0;i<12;i++)(window as any).__progress()})
  await page.evaluate(()=>(window as any).__afterWorkerWork())
  assert.equal(await page.evaluate(()=>(window as any).__requests.filter((r:any)=>r.url.includes('/worker-a/report')).length),afterStart,'token/progress revisions do not refetch the report')
  assert.equal(await page.evaluate(()=>(window as any).__requests.filter((r:any)=>r.url.startsWith('/api/codevalanche-desktop/agent/runs?')).length),histories,'progress revisions do not reload native run history')
  await page.evaluate(()=>(window as any).__advance('finished'))
  await page.getByTestId('composer-worker-a').getByText('New external final answer',{exact:true}).waitFor({timeout:4000})
  await page.waitForFunction(()=>(window as any).__panels['worker-a'].isRunningAgent===false,undefined,{timeout:8000})
  assert.equal(await page.getByTestId('composer-worker-a').getByText('Original completed answer',{exact:true}).count(),1,'refresh keeps the canonical older answer')
  assert.equal(await editorFor(page,'coordinator').inputValue(),'Coordinator unsent draft')
  assert.equal(await editorFor(page,'worker-a').inputValue(),'Worker unsent draft')
  assert.equal(await page.evaluate(()=>(window as any).__mounts['worker-a']),1,'refresh preserves the actual Container and composer')
  assert.equal(await page.evaluate(()=>(window as any).__panels.coordinator.selectedChatModelId),'codex:gpt-6.1-terra')
  assert.equal(await page.evaluate(()=>(window as any).__requests.filter((r:any)=>r.url==='/api/codevalanche-desktop/agent/runs'&&r.method!=='GET').length),0,'observing never admits or controls a run')
  assert.deepEqual(errors,[])
})

test("a worker run completed between native views refreshes the same mounted final",async t=>{
  const {page,errors}=await mount(t)
  await page.evaluate(()=>(window as any).__openWorker())
  await editorFor(page,'worker-a').fill('Keep the idle draft')
  await page.getByTestId('composer-worker-a').getByText('Original completed answer',{exact:true}).waitFor({timeout:5000})
  await page.evaluate(()=>(window as any).__advance('finished'))
  await page.getByTestId('composer-worker-a').getByText('New external final answer',{exact:true}).waitFor({timeout:4000})
  assert.equal(await editorFor(page,'worker-a').inputValue(),'Keep the idle draft')
  assert.equal(await page.evaluate(()=>(window as any).__mounts['worker-a']),1)
  assert.deepEqual(errors,[])
})

test("a different coordinator scope cannot invalidate the mounted worker and a late worker report cannot cross targets",async t=>{
  const {page,errors}=await mount(t)
  await page.evaluate(()=>(window as any).__openWorker())
  await editorFor(page,'worker-a').fill('A remains private')
  const reports=()=>page.evaluate(()=>(window as any).__requests.filter((r:any)=>r.url.includes('/worker-a/report')).length)
  const before=await reports()
  await page.evaluate(()=>(window as any).__context({workspaceId:'foreign-workspace'}))
  await page.evaluate(()=>(window as any).__advance('finished'))
  await page.evaluate(()=>(window as any).__afterWorkerWork())
  assert.equal(await reports(),before,'a foreign workspace revision is ignored')
  await page.evaluate(()=>(window as any).__context({conversationId:'foreign-coordinator'}))
  await page.evaluate(()=>(window as any).__afterWorkerWork())
  assert.equal(await reports(),before,'a different coordinator revision is ignored')
  await page.evaluate(()=>{(window as any).__holdNextWorkerReport=true;(window as any).__context({})})
  await page.waitForFunction(()=>(window as any).__heldReports.length===1)
  await page.evaluate(()=>(window as any).__openWorker('worker-b'))
  await editorFor(page,'worker-b').fill('B remains separate')
  await page.evaluate(()=>(window as any).__releaseReports())
  await page.evaluate(()=>(window as any).__afterWorkerWork())
  assert.equal(await editorFor(page,'worker-b').inputValue(),'B remains separate')
  assert.equal(await editorFor(page,'worker-a').count(),0)
  assert.equal(await page.evaluate(()=>(window as any).__panels['worker-b'].selectedChatRunModelChoice?.modelId),'claude-haiku-5-5')
  assert.deepEqual(errors,[])
})

type ContextWindowFixture = Window & {
  __rotateContextOwner: () => Promise<void>
  __contextActor: () => string | undefined
  __releaseContextReport?: () => void
  __mounts: { coordinator: number }
  __panels: { coordinator: { desktopAgentProjection?: { contextOccupancy?: unknown }; contextOccupancySnapshot?: unknown } }
}

test("the mounted Coordinator meter clears a prior account reading until the next scoped report", async t => {
  const { page, errors } = await mount(t, { contextAuthority: true })
  const meter = page.getByTestId("composer-coordinator").getByTestId("codevalanche-context-window-meter")
  await page.waitForFunction(() => /42[,. ]?000/u.test(document.querySelector('[data-testid="codevalanche-context-window-meter"]')?.getAttribute("aria-label") ?? ""))
  assert.equal(await meter.getAttribute("data-occupancy-provenance"), "provider_reported")
  assert.equal(await page.evaluate(() => (window as ContextWindowFixture).__contextActor()), "owner-fixture")

  await page.evaluate(() => (window as ContextWindowFixture).__rotateContextOwner())
  await page.waitForFunction(() => {
    const fixture = window as ContextWindowFixture
    const panel = fixture.__panels.coordinator
    return fixture.__releaseContextReport && !panel.desktopAgentProjection?.contextOccupancy && !panel.contextOccupancySnapshot
  }, undefined, { timeout: 8_000 })
  assert.equal(await page.evaluate(() => (window as ContextWindowFixture).__contextActor()), "owner-other")
  assert.equal(await page.evaluate(() => (window as ContextWindowFixture).__mounts.coordinator), 1)
  assert.deepEqual({
    provenance: await meter.getAttribute("data-occupancy-provenance"),
    showsPriorCount: /42[,. ]?000/u.test(await meter.getAttribute("aria-label") ?? ""),
  }, { provenance: "unavailable", showsPriorCount: false })

  await page.evaluate(() => (window as ContextWindowFixture).__releaseContextReport!())
  await page.waitForFunction(() => /91[,. ]?000/u.test(document.querySelector('[data-testid="codevalanche-context-window-meter"]')?.getAttribute("aria-label") ?? ""))
  assert.match(await meter.getAttribute("aria-label") ?? "", /400[,. ]?000/u)
  assert.doesNotMatch(await meter.getAttribute("aria-label") ?? "", /42[,. ]?000/u)
  assert.deepEqual(errors, [])
})

test("reopening a previously viewed worker renders immediately from scoped cache without blanking to loading", async t => {
  const { page, errors } = await mount(t)
  await page.evaluate(() => (window as any).__openWorker("worker-a"))
  await page.getByTestId("composer-worker-a").getByText("Original completed answer", { exact: true }).waitFor({ timeout: 5000 })

  // Switch away to worker-b, then hold worker-a's next report and switch back.
  await page.evaluate(() => (window as any).__openWorker("worker-b"))
  await editorFor(page, "worker-b").waitFor({ timeout: 5000 })
  await page.evaluate(() => { (window as any).__holdNextWorkerReport = true; (window as any).__openWorker("worker-a") })
  await page.waitForFunction(() => (window as any).__heldReports.length === 1, undefined, { timeout: 5000 })

  // While the background /report refresh is still in flight, worker-a must already render its cached history (no LoadingState blanking).
  assert.equal(
    await page.getByTestId("composer-worker-a").getByText("Original completed answer", { exact: true }).count(),
    1,
    "revisiting worker-a must immediately show its cached messages instead of a loading spinner",
  )
  const mountsBeforeRefresh = await page.evaluate(() => (window as any).__mounts["worker-a"])

  // Release the background refresh: updates in place without remounting the container.
  await page.evaluate(() => (window as any).__advance("finished"))
  await page.evaluate(() => (window as any).__releaseReports())
  await page.getByTestId("composer-worker-a").getByText("New external final answer", { exact: true }).waitFor({ timeout: 5000 })
  assert.equal(await page.evaluate(() => (window as any).__mounts["worker-a"]), mountsBeforeRefresh, "background refresh must not remount AgentChatContainer")

  // Switching account owner must never reuse the previous owner's cached worker report.
  await page.evaluate(() => { (window as any).__holdNextWorkerReport = true; (window as any).__changeOwner() })
  await page.waitForFunction(() => (window as any).__heldReports.length === 1, undefined, { timeout: 5000 })
  assert.equal(await page.getByTestId("composer-worker-a").count(), 0, "another owner must never see the previous owner's cached worker report")
  await page.evaluate(() => (window as any).__releaseReports())
  assert.deepEqual(errors, [])
})

test("an automation's live run, which no window started, is followed when its conversation is opened",async t=>{
  // Nothing here knows the run but the app's own running-work answer.
  const script=(await fixtureScript({"app/studio/_components/useCodevalancheRunningWork":`
    const R=require('react'),listeners=new Set();let live=null;
    window.__live=runId=>{live=runId;for(const l of [...listeners])l()};
    module.exports=new Proxy({__esModule:true,runningWorkStreamEnabled:true,
      useCodevalancheRunningWorkConversationRun:({conversationId})=>{
        const runId=R.useSyncExternalStore(l=>{listeners.add(l);return()=>listeners.delete(l)},()=>live);
        const own=conversationId==='worker-a'?runId:null;
        return R.useMemo(()=>({runId:own,sessionScope:'s',streamEnabled:true,receipt:{epoch:'e',seq:1,runId:own,status:own?'running':null}}),[own])}},
      {get:(o,k)=>k in o?o[k]:k.startsWith('use')?()=>null:()=>()=>{}})`})).replaceAll("run-new","run_automation_new")
  const {page,errors}=await mount(t,{},script)
  await page.evaluate(()=>(window as any).__context({conversationId:'foreign-coordinator',overview:{coordinatorConversationId:'foreign-coordinator',lifecycle:'active',threads:[],tasks:[]}}))
  await page.evaluate(()=>(window as any).__openWorker())
  await page.getByTestId('composer-worker-a').getByText('Original completed answer',{exact:true}).waitFor({timeout:5000})
  // It starts while the conversation is already open: the history read at the open does not list it.
  await page.evaluate(()=>{(window as any).__advance('running');(window as any).__live('run_automation_new')})
  await page.getByTestId('composer-worker-a').getByText('Inspecting the new external change.').first().waitFor({timeout:6000})
  assert.equal(await page.evaluate(()=>(window as any).__requests.filter((r:any)=>r.url==='/api/codevalanche-desktop/agent/runs'&&r.method!=='GET').length),0,'following never starts or controls a run')
  assert.deepEqual(errors,[])
})
