import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// Real CoordinatorFrame, discovery/store/view hooks, WorkerPanel and Containers.
// No hand-built CoordinatorContext; transport supplies native-shaped data.
const empty = "module.exports=new Proxy({__esModule:true},{get:(o,k)=>k in o?o[k]:()=>null});"
const panelProbe = `const R=require('react');const Real=require('@/app/studio/_components/CodevalancheStudioChatPanel.tsx').CodevalancheStudioChatPanel;exports.CodevalancheStudioChatPanel=p=>{
  window.__panels[p.conversationId]=p;R.useEffect(()=>{window.__mounts[p.conversationId]=(window.__mounts[p.conversationId]||0)+1},[]);
  return R.createElement('section',{'data-testid':'composer-'+p.conversationId},R.createElement(Real,p))};`

async function fixtureScript() {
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
  }, entry: `
    import React from 'react';import{createRoot}from'react-dom/client';
    import { unstable_IdlePriority, unstable_scheduleCallback } from 'scheduler';
    window.__afterWorkerWork=()=>new Promise(resolve=>unstable_scheduleCallback(unstable_IdlePriority,resolve));
    import{AgentChatContainer}from'@/app/studio/_components/containers/AgentChatContainer';
    import{CodevalancheStudioProjectWorkerPanel}from'@/app/studio/_components/CodevalancheStudioProjectWorkerPanel';
    import{TooltipProvider}from'@/components/ui/tooltip';
    import{CodevalancheStudioCoordinatorFrame}from'@/app/studio/_components/CodevalancheStudioCoordinatorWorkspace';
    import{windowRunState as replay}from'@/tests/_helpers/windowRunStates';
    import{getCodevalancheSessionSnapshot,refreshCodevalancheSession}from'@/lib/codevalanche/session/codevalancheSessionStore';
    import{writeStoredAppModelPreference}from'@/app/studio/_components/containers/studioComposerDraftStorage';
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
    let stage='old',taskRevision=1,heldReport=null;const attentionControllers=[];const attentionHint=()=>{for(const controller of attentionControllers)controller.enqueue(new TextEncoder().encode('data: '+JSON.stringify({registryRevision:taskRevision,materializationRevision:taskRevision})+'\\n\\n'))};const coordinatorSummary={coordinatorConversationId:'coordinator',lifecycle:'active',goal:config.goal??null,sourceRevision:1,working:false,counts:{total:1,working:0,queued:0,waiting:0,notVerified:1,accepted:0,stopped:0,verified:null}};
    const entry=(id,role,body,runId)=>({id,kind:role==='assistant'?'agent':'user',title:role==='assistant'?'Assistant':'Owner',body,relatedId:runId,status:'success',changedPaths:[],changedFiles:[],changedFileDiffs:[],createdAt:'2026-11-13T02:00:00Z'});
    const oldEntries=[entry('old-user','user','Original task','run-old'),entry('old-answer','assistant','Original completed answer','run-old')];
    const report=(id,worker=false)=>{const choice=id==='worker-b'?haiku:sonnet;const entries=!worker?[]:stage==='old'?oldEntries:[...oldEntries,entry('new-task','user','From Coordinator: inspect the second change','run-new'),...(stage==='finished'?[entry('new-answer','assistant','New external final answer','run-new')]:[])];return {workspaceId:workspace.id,workspaceName:'Fixture',entries,entryTotal:entries.length,promptPresets:[],generatedAt:'2026-11-13T02:00:'+String(taskRevision).padStart(2,'0')+'Z',modelId:worker?choice.driverId+':'+choice.modelId:'codex:gpt-6.1-terra',modelPreference:worker?{modelChoice:choice,reasoningEffort:null}:null,permissionMode:worker?'bypassPermissions':null,goals:[]}};
    const event=(seq,kind,payload)=>({v:1,runId:'run-new',seq,ts:'2026-11-13T02:00:01Z',kind,payloadV:1,payload});
    const journal=()=>{const tool={toolCallId:'external',capabilityId:'external_agent.run',providerId:'external-agent'};return [event(1,'run.started',{actor:{id:'owner',kind:'local_user'},workspace:{id:workspace.id,rootRef:'local:C:/isolated/fixture',conversationId:'worker-a'},engine:{selectedModelId:'anthropic-cli:claude-sonnet-5-5',modelChoice:sonnet,source:'manual'},goal:null,permissionMode:'ask',permissionSnapshot:[],fullAccessAuthority:null,retryOfRunId:null,parentRunId:null,correlationId:'fixture'}),event(2,'tool.requested',{...tool,input:{prompt:'Inspect second change.'},cancelPolicy:'boundary_only'}),event(3,'tool.started',tool),event(4,'tool.stdout',{...tool,chunk:JSON.stringify({format:'codevalanche.assistant_delta.v1',itemId:'message',text:'Inspecting the new external change.',done:false})}),...(stage==='finished'?[event(5,'tool.resolved',{...tool,output:{assistantMessage:'New external final answer',worktreePath:'C:/isolated/fixture',exitCode:0,diffArtifact:{artifactId:'diff',format:'unified_diff',content:''}}}),event(6,'run.finished',{reason:'completed'})]:[])];};
    window.__heldReports=[];window.__heldModels=[];window.__releaseModels=()=>{for(const done of window.__heldModels.splice(0))done()};window.__setModels=mode=>{models=mode==='all'?allModels:mode==='terra'?allModels.slice(0,1):allModels.map(m=>m.modelChoice.driverId==='anthropic-cli'?{...m,modelChoice:{...m.modelChoice,connectionId:'foreign-account'}}:m);window.dispatchEvent(new Event('codevalanche-desktop-provider-runtime-changed'))};
    window.__releaseReports=()=>{for(const done of window.__heldReports.splice(0))done()};
    window.fetch=async(url,init={})=>{
      url=String(url);const u=new URL(url,location.href),method=init.method||'GET';let body=null;try{body=JSON.parse(init.body)}catch{}
      window.__requests.push({url,method,body,stage});
      const json=x=>new Response(JSON.stringify(x),{headers:{'content-type':'application/json'}});
      if(u.pathname==='/api/codevalanche/auth/session'&&method==='GET')return json({ok:true,session:subject});
      if(u.pathname==='/api/codevalanche/workspaces/'+workspace.id+'/projects'){
        if(u.searchParams.get('attentionDiscovery')==='1')return json({ok:true,discovery:u.searchParams.get('conversationId')==='coordinator'&&!config.noScope?{scopeKey:'missions:'+workspace.id+':coordinator',workspaceId:workspace.id,conversationId:'coordinator',readUrl:'/api/codevalanche/workspaces/'+workspace.id+'/projects/attention?conversationId=coordinator',streamUrl:'/api/codevalanche/workspaces/'+workspace.id+'/projects/attention/stream?conversationId=coordinator',materializationRevision:1}:null});
        if(u.searchParams.get('view')==='overview')return json({ok:true,view:{coordinatorConversationId:'coordinator',lifecycle:'active',summary:coordinatorSummary,threads:[],tasks:[{assignmentId:'agent-a',threadId:'agent-a',conversationId:'worker-a',title:'Inspect the change',taskRevision,assignmentRevision:taskRevision,state:stage==='running'?'working':'done',nativeWorking:stage==='running'}]}});
      }
      if(u.pathname.endsWith('/projects/attention'))return json({ok:true,registryRevision:taskRevision,materializationRevision:taskRevision,blocks:[]});
      if(u.pathname.endsWith('/projects/attention/stream'))return new Response(new ReadableStream({start(controller){attentionControllers.push(controller)}}),{headers:{'Content-Type':'text/event-stream'}});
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
    function App(){const[target,setTarget]=React.useState(null),[owner,setOwner]=React.useState(subject),[revision,setRevision]=React.useState(0),[context,setContext]=React.useState({});window.__context=value=>setContext(value);window.__openWorker=(id='worker-a')=>setTarget(id);window.__changeOwner=()=>setOwner({tenantId:'tenant-other',userId:'owner-other'});window.__revision=()=>setRevision(n=>n+1);window.__advance=(next)=>{stage=next;taskRevision++;attentionHint();setRevision(n=>n+1)};window.__progress=()=>{taskRevision++;setRevision(n=>n+1)};React.useEffect(()=>{window.__ready=true},[]);const props={...base,composerDraftStorageSubject:owner,selectedWorkspace:{...workspace,updatedAt:'2026-11-13T00:00:0'+revision+'Z'}};const coordinator={workspaceId:workspace.id,conversationId:'coordinator',workspaceName:'Fixture',overview:{coordinatorConversationId:'coordinator',lifecycle:'active',threads:[],tasks:[{assignmentId:'agent-a',threadId:'agent-a',conversationId:'worker-a',title:'Inspect the change',taskRevision,assignmentRevision:taskRevision,state:stage==='running'?'working':'done',nativeWorking:stage==='running'}]},refresh(){},openThread(){},requestModelPicker(){},modelPickerOpened(){},onSettings(){},onOpenFile(){}};return <CodevalancheStudioCoordinatorFrame conversations={config.rename?[{id:'worker-a',title:revision?'Renamed worker':'Inspect the change'}]:undefined} coordinatorMode workspaceId={workspace.id} conversationId='coordinator' workspaceName='Fixture' workspaceRootDir={workspace.rootDir} coordinatorSummary={coordinatorSummary} onOpenFile={()=>{}}><AgentChatContainer {...props} conversationId="coordinator" conversation={report('coordinator')}/>{target?<CodevalancheStudioProjectWorkerPanel {...props} conversations={config.rename?[{id:'worker-a',title:revision?'Renamed worker':'Inspect the change'}]:undefined} target={{...owner,workspaceId:workspace.id,coordinatorConversationId:'coordinator',conversationId:target,title:target}} controls={null}/>:null}</CodevalancheStudioCoordinatorFrame>}
    void refreshCodevalancheSession().then(()=>{
      if(!getCodevalancheSessionSnapshot().authorized)throw new Error('Fixture session was not confirmed');
      createRoot(document.getElementById('root')).render(<TooltipProvider><App/></TooltipProvider>);
    });
  ` })
}

const editorFor=(page: import('@playwright/test').Page,id:string)=>page.getByTestId('composer-'+id).locator('textarea[aria-haspopup=listbox]')

async function mount(t: Parameters<typeof openCodevalancheChromiumBundle>[0], config = {}, {fakeClock=false} = {}) {
  const script = await fixtureScript()
  const browser = await chromium.launch({headless:true});t.after(()=>browser.close())
  const page = await browser.newPage()
  await page.route('**/companions/*.png',route=>route.fulfill({contentType:'image/png',body:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=','base64')}))
  await page.addInitScript(value => { (window as any).__fixtureConfig=value }, config)
  const {errors} = await openCodevalancheChromiumBundle(t, script, {page,origin:'http://127.0.0.1:45117',fakeClock})
  await page.waitForFunction(() => !!(window as any).__panels?.coordinator, undefined, { timeout: 10_000 })
  await page.waitForFunction(() => (window as any).__panels.coordinator.chatModelsStatus !== "loading", undefined, { timeout: 10_000 })
  return {page,errors}
}

for(const goal of ['Legacy saved goal',null])test('actual coordinator parent discovers mounted worker changes with goal='+String(goal),async t=>{
  const {page,errors}=await mount(t,{goal},{fakeClock:true})
  await editorFor(page,'coordinator').fill('KEEP COORDINATOR')
  await page.evaluate(()=>(window as any).__openWorker())
  await editorFor(page,'worker-a').fill('KEEP WORKER')
  await page.getByTestId('composer-worker-a').getByText('Original completed answer',{exact:true}).waitFor()
  await page.evaluate(()=>(window as any).__advance('running'))
  await page.waitForFunction(()=>(window as any).__panels['worker-a'].isRunningAgent===true,undefined,{timeout:5000}).catch(async()=>assert.fail(JSON.stringify(await page.evaluate(()=>({requests:(window as any).__requests.map((r:any)=>r.url),working:(window as any).__panels['worker-a'].isRunningAgent,body:document.body.innerText.slice(-500)})))))
  await page.getByTestId('composer-worker-a').getByText('From Coordinator: inspect the second change',{exact:true}).waitFor()
  await page.waitForFunction(()=>(window as any).__requests.some((r:any)=>
    r.url.includes('/agent/runs/run-new/events/stream?afterSeq=4')),undefined,{timeout:5000})

  const beforeFinish=await page.evaluate(()=>(window as any).__requests.filter((r:any)=>r.url.includes('/worker-a/report')).length)
  await page.evaluate(()=>(window as any).__advance('finished'))
  await page.getByTestId('composer-worker-a').getByText('New external final answer',{exact:true}).waitFor({timeout:5000})
  // Attention has materialized the report; the fixture's per-run SSE stays quiet.
  // Drive the watcher's normal safety read without racing Playwright's 5 s deadline.
  await page.clock.runFor(5000)
  await page.waitForFunction(()=>(window as any).__panels['worker-a'].isRunningAgent===false,undefined,{timeout:5000})
  assert.ok(await page.evaluate(()=>(window as any).__requests.some((r:any)=>r.method==='GET'
    && r.stage==='finished' && r.url.includes('/agent/runs/run-new/events?afterSeq=4')
    && !r.url.includes('/stream'))),'the worker reads terminal truth from the run, separately from Attention')
  assert.ok(await page.evaluate(()=>(window as any).__requests.filter((r:any)=>r.url.includes('/worker-a/report')).length)>beforeFinish)
  assert.equal(await editorFor(page,'coordinator').inputValue(),'KEEP COORDINATOR')
  assert.equal(await editorFor(page,'worker-a').inputValue(),'KEEP WORKER')
  assert.equal(await page.evaluate(()=>(window as any).__mounts['worker-a']),1)
  assert.equal(await page.evaluate(()=>(window as any).__requests.filter((r:any)=>r.url==='/api/codevalanche-desktop/agent/runs'&&r.method!=='GET').length),0)
  assert.deepEqual(errors,[])
})

test('goal-less actual coordinator parent refreshes a whole worker turn between view reads',async t=>{
  const {page,errors}=await mount(t,{goal:null})
  await editorFor(page,'coordinator').fill('KEEP COORDINATOR')
  await page.evaluate(()=>(window as any).__openWorker())
  await editorFor(page,'worker-a').fill('KEEP WORKER')
  await page.getByTestId('composer-worker-a').getByText('Original completed answer',{exact:true}).waitFor()
  await page.waitForFunction(()=>(window as any).__requests.some((r:any)=>r.url.includes('view=overview')))
  await page.evaluate(()=>(window as any).__advance('finished'))
  await page.getByTestId('composer-worker-a').getByText('New external final answer',{exact:true}).waitFor({timeout:5000})
  await page.waitForFunction(()=>(window as any).__panels['worker-a'].isRunningAgent===false)
  assert.equal(await editorFor(page,'coordinator').inputValue(),'KEEP COORDINATOR')
  assert.equal(await editorFor(page,'worker-a').inputValue(),'KEEP WORKER')
  assert.equal(await page.evaluate(()=>(window as any).__mounts['worker-a']),1)
  assert.equal(await page.evaluate(()=>(window as any).__requests.filter((r:any)=>r.url==='/api/codevalanche-desktop/agent/runs'&&r.method!=='GET').length),0)
  assert.deepEqual(errors,[])
})

test('native missing coordinator scope stays quiet and cannot invent worker activity',async t=>{
  const {page,errors}=await mount(t,{goal:null,noScope:true})
  await page.evaluate(()=>(window as any).__openWorker())
  await page.getByTestId('composer-worker-a').getByText('Original completed answer',{exact:true}).waitFor()
  await page.evaluate(()=>(window as any).__afterWorkerWork())
  const requests=await page.evaluate(()=>(window as any).__requests.map((r:any)=>r.url))
  assert.equal(requests.filter((url:string)=>url.includes('attentionDiscovery=1')&&url.includes('conversationId=coordinator')).length,1,'one scoped shared fallback probe')
  assert.equal(requests.filter((url:string)=>url.includes('view=overview')||url.includes('/projects/attention')).length,0,'no stream/view without native discovery')
  assert.equal(await page.evaluate(()=>(window as any).__panels['worker-a'].isRunningAgent),false)
  assert.equal(await page.evaluate(()=>(window as any).__requests.filter((r:any)=>r.url==='/api/codevalanche-desktop/agent/runs'&&r.method!=='GET').length),0)
  assert.deepEqual(errors,[])
})

test('a renamed worker keeps one visible destination and its own draft', async t=>{
  const {page,errors}=await mount(t,{rename:true})
  const worker=editorFor(page,'worker-a')
  await page.evaluate(()=>(window as any).__openWorker())
  await worker.waitFor({timeout:8000})
  await page.waitForFunction(()=>document.querySelector('[data-testid="composer-worker-a"] textarea[aria-haspopup=listbox]')?.getAttribute("placeholder")?.includes('Inspect the change'),undefined,{timeout:6000})
  await worker.fill("Keep here")
  await page.evaluate(()=>(window as any).__revision())
  await page.evaluate(()=>(window as any).__afterWorkerWork())
  assert.equal(await page.getByRole("heading",{name:"Renamed worker"}).count(),1)
  assert.match((await worker.getAttribute("placeholder")) ?? "", /Renamed worker/)
  assert.equal(await worker.inputValue(),"Keep here")
  assert.equal(await editorFor(page,"coordinator").inputValue(),"")
  assert.deepEqual(errors,[])
})
