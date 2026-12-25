import assert from "node:assert/strict"
import test from "node:test"
import {execFileSync} from "node:child_process"
import path from "node:path"
import {getEnvironment} from "../../lib/config/environment.ts"
import {motionRegressionCss} from "../_helpers/codevalancheMotionRegression.mts"
import {PLAYLIST_TEST_IDS} from "../../components/ui/test-ids.ts"
import {CODEVALANCHE_STUDIO_MESSAGES_AR} from "../../lib/localization/bundles/arStudio.ts"
import { chromium } from "@playwright/test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB, CODEVALANCHE_TEST_REPO_ROOT, createCodevalancheStudioTranslatorStub } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// Actual Missions SQLite writes/reloads supply the task DTOs. The native
// journal is replayed by the real Container observation path; no busy prop is set.
let bridgeCache: any
function nativeViews() {
  if (bridgeCache) return bridgeCache
  const environment = getEnvironment()
  const testTarget = environment.CODEVALANCHE_TEST_CARGO_TARGET_DIR
  if (testTarget !== undefined && !path.isAbsolute(testTarget)) {
    throw new Error("CODEVALANCHE_TEST_CARGO_TARGET_DIR must be an absolute path")
  }
  const targetDir = testTarget === undefined ? undefined : path.normalize(testTarget)
  const targetArgs = targetDir === undefined ? [] : ["--target-dir", targetDir]
  const output = execFileSync("cargo", ["+1.100.1", "test", "--locked", "--offline",
    "--manifest-path", path.join(CODEVALANCHE_TEST_REPO_ROOT, "desktop/native/rust/Cargo.toml"),
    ...targetArgs, "--jobs", "3", "-p", "codevalanche-missions", "--lib", "--", "--exact", "--nocapture",
    "engine_tests::owner_actions_tests::verification_scope_bridge_emits_real_persisted_footer_stages",
    "engine_tests::owner_actions_tests::sidebar_close_projection_survives_reload_and_owner_reopen"], {
    cwd: CODEVALANCHE_TEST_REPO_ROOT, encoding: "utf8", maxBuffer: 4 * 1024 * 1024,
    env: targetDir === undefined ? undefined : { ...environment, CARGO_TARGET_DIR: targetDir },
  })
  const lines = output.split(/\r?\n/u)
  const extract = (prefix: string) => {
    const markers = lines.filter(line => line.startsWith(prefix))
    if (markers.length !== 1) throw new Error(`Expected one native Missions marker: ${prefix}`)
    return JSON.parse(markers[0].slice(prefix.length))
  }
  const verification = extract("MISSIONS_VERIFICATION_SCOPE_BRIDGE=")
  const close = extract("MISSION_SIDEBAR_CLOSE_BRIDGE=")
  const settledTask = verification.unverified?.tasks?.[0]
  const settledState = settledTask?.state
  if (typeof settledState !== "string") throw new Error("The settled Missions overview has no task state")
  assert.equal(settledState, "done_not_verified", "the persisted owner result must stay unverified before the new check")
  const originalTask = verification.before.tasks[0]
  const checkedTask = verification.verified.tasks[0]
  assert.equal(settledTask.summary, "New owner result")
  assert.equal(settledTask.check?.evidence ?? null, null)
  assert.equal(settledTask.conversationId, originalTask.conversationId)
  assert.equal(checkedTask.conversationId, originalTask.conversationId)
  assert.equal(originalTask.state, "verified")
  assert.equal(originalTask.check?.evidence?.kind, "read")
  assert.equal(originalTask.check?.evidence?.runId, "run_1")
  assert.equal(checkedTask.state, "verified")
  assert.equal(checkedTask.check?.evidence?.kind, "read")
  assert.equal(checkedTask.check?.evidence?.runId, "run_owner_new")
  assert.equal(verification.working.tasks[0].nativeWorking, false, "the native owner run remains observational Idle in Missions")
  bridgeCache = { verification, close }
  return bridgeCache
}
const empty = "module.exports=new Proxy({__esModule:true},{get:(o,k)=>k in o?o[k]:()=>null});"
const panelProbe = `const R=require('react');const Real=require('@/app/studio/_components/CodevalancheStudioChatPanel.tsx').CodevalancheStudioChatPanel;exports.CodevalancheStudioChatPanel=p=>{
  window.__panels[p.conversationId]=p;R.useEffect(()=>{window.__mounts[p.conversationId]=(window.__mounts[p.conversationId]||0)+1},[]);
  return R.createElement('section',{'data-testid':'composer-'+p.conversationId},R.createElement(Real,p))};`

async function fixtureScript(direction: "ltr"|"rtl"="ltr") {
  const persisted=nativeViews()
  const translator=direction==="rtl"?createCodevalancheStudioTranslatorStub(CODEVALANCHE_STUDIO_MESSAGES_AR,"ar"):CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB
  return buildCodevalancheChromiumBundle({ stubsBySpec: {
    "next/navigation": "exports.useRouter=()=>({push(){},refresh(){},replace(){}});exports.useSearchParams=()=>new URLSearchParams();exports.usePathname=()=>'/studio';",
    "next/link": "const R=require('react');module.exports=p=>R.createElement('a',p,p.children);",
    "next/image": "const R=require('react');module.exports=p=>R.createElement('img',p);",
    "lucide-react": CODEVALANCHE_ICON_STUB,
    "@/app/studio/_components/CodevalancheStudioChatPanel": panelProbe,
  }, stubsByModule: {
    "lib/localization/codevalancheStudioLocalization": translator + "\ntranslator.has=key=>key in COPY;",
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
    import{CodevalancheStudioCoordinatorContext}from'@/app/studio/_components/codevalancheStudioCoordinatorContext';
    import{replayCodevalancheAgentRunState as replay}from'@/lib/agent/codevalancheAgentRunStateReducer';
    import{codevalancheStudioAgentBand}from'@/app/studio/_components/CodevalancheStudioAgentBands';
    import{writeStoredAppModelPreference}from'@/app/studio/_components/containers/studioComposerDraftStorage';
    window.codevalancheDesktop={enabled:true,source:'local-sidecar',platform:'windows'};
    window.__panels={};window.__requests=[];window.__errors=[];window.__mounts={};
    const persisted=${JSON.stringify(persisted)};
    const config=window.__fixtureConfig??{},subject={tenantId:'tenant-fixture',userId:'owner-fixture'};
    const views=persisted.verification,workerId=views.before.tasks[0].conversationId,coordinatorId=views.before.coordinatorConversationId;
    const otherWorker=persisted.close.before.tasks.find(task=>task.nativeWorking).conversationId;
    const activeConversation=config.otherBusy?otherWorker:workerId,activeRun=config.otherBusy?'run_3':'run_owner_new';
    const originalTask=views.before.tasks[0],originalRun=originalTask.check.evidence.runId;
    const finalAnswer=views.unverified.tasks[0].summary;
    const workspace={id:'ws1',tenantId:subject.tenantId,ownerId:subject.userId,name:'Fixture',rootDir:'C:/isolated/fixture',slug:'fixture',templateId:'general_code_project',createdAt:'2026-11-13T00:00:00Z',updatedAt:'2026-11-13T00:00:00Z',gitInitialized:false,latestCommitSha:null,projectContextId:null};
    window.__ids={worker:workerId,coordinator:coordinatorId,other:otherWorker};
    const terra={connectionId:'codex-fixture',driverId:'codex',modelId:'gpt-6.1-terra',harnessId:'codex'};
    const sonnet={connectionId:'claude-fixture',driverId:'anthropic-cli',modelId:'claude-sonnet-5-5',harnessId:'claude-code'};
    const haiku={...sonnet,modelId:'claude-haiku-5-5'};
    const local={connectionId:'local-fixture',driverId:'creator-local',modelId:'lfm2.5:24b-a2b',harnessId:'codex'};
    const row=(id,label,choice)=>({id,label,provider:choice.driverId,providerId:choice.driverId,providerStatus:'ready',isDefault:id.startsWith('codex:'),modelChoice:choice,harnessAvailability:[{harnessId:choice.harnessId,executable:true,reason:null}]});
    const allModels=[row('codex:gpt-6.1-terra','GPT 6.1 Terra',terra),row('claude:claude-sonnet-5-5','Claude Sonnet 5.5',sonnet),row('claude:claude-haiku-5-5','Claude Haiku 5.5',haiku),row('creator-local:lfm2.5:24b-a2b','LFM2.5',local)];
    let models=config.onlyTerra?allModels.slice(0,1):config.foreignAccount?allModels.map(m=>m.modelChoice.driverId==='anthropic-cli'?{...m,modelChoice:{...m.modelChoice,connectionId:'foreign-account'}}:m):allModels;
    let stage=config.otherBusy?'other':config.initialStage??'old',taskRevision=1,heldReport=null;
    const entry=(id,role,body,runId)=>({id,kind:role==='assistant'?'agent':'user',title:role==='assistant'?'Assistant':'Owner',body,relatedId:runId,status:'success',changedPaths:[],changedFiles:[],changedFileDiffs:[],createdAt:'2026-11-13T02:00:00Z'});
    const oldEntries=[entry('old-user','user','Original task',originalRun),entry('old-answer','assistant',originalTask.summary,originalRun)];
    const report=(id,worker=false)=>{const choice=id==='worker-b'?haiku:sonnet;const entries=!worker?[]:stage==='old'?oldEntries:[...oldEntries,entry('new-task','user','From Coordinator: inspect the second change',activeRun),...((stage==='finished'||stage==='verified')?[entry('new-answer','assistant',finalAnswer,activeRun)]:[])];return {workspaceId:workspace.id,workspaceName:'Fixture',entries,entryTotal:entries.length,promptPresets:[],generatedAt:'2026-11-13T02:00:'+String(taskRevision).padStart(2,'0')+'Z',modelId:worker?choice.driverId+':'+choice.modelId:'codex:gpt-6.1-terra',modelPreference:worker?{modelChoice:choice,reasoningEffort:null}:null,permissionMode:worker?'bypassPermissions':null,goals:[]}};
    const event=(seq,kind,payload)=>({v:1,runId:activeRun,seq,ts:'2026-11-13T02:00:01Z',kind,payloadV:1,payload});
    const journal=()=>{const tool={toolCallId:'external',capabilityId:'external_agent.run',providerId:'external-agent'};return [event(1,'run.started',{actor:{id:'owner',kind:'local_user'},workspace:{id:workspace.id,rootRef:'local:C:/isolated/fixture',conversationId:activeConversation},engine:{selectedModelId:'anthropic-cli:claude-sonnet-5-5',modelChoice:sonnet,source:'manual'},goal:null,permissionMode:'ask',permissionSnapshot:[],fullAccessAuthority:null,retryOfRunId:null,parentRunId:null,correlationId:'fixture'}),event(2,'tool.requested',{...tool,input:{prompt:'Inspect second change.'},cancelPolicy:'boundary_only'}),event(3,'tool.started',tool),event(4,'tool.stdout',{...tool,chunk:JSON.stringify({format:'codevalanche.assistant_delta.v1',itemId:'message',text:'Inspecting the new external change.',done:false})}),...((stage==='finished'||stage==='verified')?[event(5,'tool.resolved',{...tool,output:{assistantMessage:finalAnswer,worktreePath:'C:/isolated/fixture',exitCode:0,diffArtifact:{artifactId:'diff',format:'unified_diff',content:''}}}),event(6,'run.finished',{reason:'completed'})]:[])];};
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
      const workerReport=u.pathname.match(/conversations\\/([^/]+)\\/report$/);
      if(workerReport){const answer={ok:true,report:report(workerReport[1],workerReport[1]!==coordinatorId),agentLoopHistory:[]};if((config.holdWorkerA||window.__holdNextWorkerReport)&&workerReport[1]===workerId){window.__holdNextWorkerReport=false;return new Promise(resolve=>window.__heldReports.push(()=>resolve(json(answer))))};return json(answer)}
      if(u.pathname==='/api/codevalanche-desktop/agent/runs'&&method==='POST')return json({ok:false,error:'fixture_stop_after_observed_admission'});
      if(u.pathname==='/api/codevalanche-desktop/agent/runs')return json({ok:true,runs:stage==='old'?[]:[{runId:activeRun,workspaceId:workspace.id,conversationId:activeConversation,status:(stage==='finished'||stage==='verified')?'finished':'running_external_agent',lastSeq:(stage==='finished'||stage==='verified')?6:4,lastTs:'2026-11-13T02:00:01Z'}]});
      if(u.pathname.endsWith('/harness-turn'))return json({ok:true,kept:false,running:false,runId:null});
      if(u.pathname.includes('/agent/runs/'+activeRun+'/events')&&!u.pathname.endsWith('/stream')){const events=journal();return json({ok:true,runId:activeRun,state:replay(events),events:events.filter(e=>e.seq>Number(u.searchParams.get('afterSeq')||0))})}
      if(u.pathname.endsWith('/agent/runs/'+activeRun+'/control'))return json({ok:true,runId:activeRun,control:{status:(stage==='finished'||stage==='verified')?'finished':'running',headSeq:(stage==='finished'||stage==='verified')?6:4}});
      if(u.pathname.endsWith('/stream'))return new Response(new ReadableStream({start(){}}),{headers:{'Content-Type':'text/event-stream'}});
      if(u.pathname.endsWith('/studio-ui-state'))return json({ok:true,state:{version:1,lastModelPreference:{modelId:models[0].id,reasoningEffort:null},workspaces:{},composerDrafts:{}}});
      return json({ok:true,goals:[],entries:[],runs:[],presets:[],plan:[],requests:[],state:null});
    };
    writeStoredAppModelPreference({modelId:models[0].id,reasoningEffort:null});
    window.__retainedBandControls=()=>{
      const active=window.__panels[workerId]?.isRunningAgent;
      if(!active)throw Error('actual native activity required');
      const settled=views.unverified.tasks[0];
      const unable={...settled,ownerStatus:{...settled.ownerStatus,group:'needs_owner',ownerNeed:'accept_or_send_back',check:'unable'},check:{outcome:'unable'}};
      const queued={...settled,state:'queued',ownerStatus:{...settled.ownerStatus,group:'working'}};
      const sentBack={...queued,state:'working',check:{outcome:'failed'}};
      return {
        unable:codevalancheStudioAgentBand(unable,false,active),
        waiting:codevalancheStudioAgentBand(queued,false,active),
        quota:codevalancheStudioAgentBand({...queued,waitingForLimit:true},false,active),
        failed:codevalancheStudioAgentBand(sentBack,false,active),
      };
    };
    const base={composerDraftStorageSubject:subject,workspaces:[workspace],selectedWorkspace:workspace,previewSession:null,workspaceModelPreference:null,selectedPath:null,intakeReport:null,agentLoopHistory:[],activityLedger:null,latestReviewCompare:null,latestReviewRunId:null,latestWorkspaceSnapshotId:null,setError:e=>window.__errors.push(e),children:()=>null};
    function App(){const[target,setTarget]=React.useState(null),[owner,setOwner]=React.useState(subject),[revision,setRevision]=React.useState(0),[context,setContext]=React.useState({});window.__context=value=>setContext(value);window.__merge=enabled=>setContext(enabled?{overview:{...views.working,tasks:views.working.tasks.map(task=>({...task,merge:{state:'merged',branch:'projects/task-copy',target:'main'}}))}}:{});window.__openWorker=(id=workerId)=>setTarget(id);window.__changeOwner=()=>setOwner({tenantId:'tenant-other',userId:'owner-other'});window.__revision=()=>setRevision(n=>n+1);window.__advance=(next)=>{stage=next;taskRevision++;setRevision(n=>n+1)};window.__progress=()=>{taskRevision++;setRevision(n=>n+1)};React.useEffect(()=>{window.__ready=true},[]);const props={...base,composerDraftStorageSubject:owner,selectedWorkspace:{...workspace,updatedAt:'2026-11-13T00:00:0'+revision+'Z'}};const view=config.otherBusy?persisted.close.before:views[stage==='old'||stage==='admitting'?'before':stage==='running'?'working':stage==='verified'?'verified':'unverified'];const coordinator={workspaceId:workspace.id,conversationId:coordinatorId,workspaceName:'Fixture',overview:view,summary:view.summary,refresh(){},openThread(){},requestModelPicker(){},modelPickerOpened(){},onSettings(){},onOpenFile(){}};return <CodevalancheStudioCoordinatorContext.Provider value={{...coordinator,...context}}><AgentChatContainer {...props} conversationId={coordinatorId} conversation={report(coordinatorId)}/>{target?<CodevalancheStudioProjectWorkerPanel {...props} target={{...owner,workspaceId:workspace.id,coordinatorConversationId:coordinatorId,conversationId:target,title:target}} controls={null}/>:null}{config.otherBusy?<AgentChatContainer {...props} conversationId={otherWorker} conversation={report(otherWorker,true)}/>:null}</CodevalancheStudioCoordinatorContext.Provider>}
    createRoot(document.getElementById('root')).render(<TooltipProvider><App/></TooltipProvider>);
  ` })
}


const pane=(page:import('@playwright/test').Page,id:string)=>page.getByTestId('composer-'+id)
const editor=(page:import('@playwright/test').Page,id:string)=>pane(page,id).locator('textarea[aria-haspopup=listbox]')

async function mount(t:Parameters<typeof openCodevalancheChromiumBundle>[0],config={},direction:'ltr'|'rtl'='ltr'){
  const script=await fixtureScript(direction)
  const browser=await chromium.launch({headless:true});t.after(()=>browser.close())
  const page=await browser.newPage({viewport:{width:1280,height:900}})
  await page.route('**/companions/*.png',route=>route.fulfill({contentType:'image/png',body:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=','base64')}))
  await page.addInitScript(value=>{(window as any).__fixtureConfig=value},config)
  const {errors}=await openCodevalancheChromiumBundle(t,script,{page,origin:'http://127.0.0.1:45119',direction,theme:direction==='rtl'?'dark':'light'})
  await page.addStyleTag({content:await motionRegressionCss()})
  const ids=await page.evaluate(()=>(window as any).__ids)
  await page.waitForFunction(id=>!!(window as any).__panels?.[id],ids.coordinator,{timeout:10000})
  await page.waitForFunction(id=>(window as any).__panels[id].chatModelsStatus!=='loading',ids.coordinator,{timeout:10000})
  return{page,errors,ids}
}

for(const direction of ['ltr','rtl'] as const)test(`actual scoped owner activity hides the old terminal band without losing either draft (${direction})`,async t=>{
  const{page,errors,ids}=await mount(t,direction==='rtl'?{initialStage:'admitting'}:{},direction)
  await editor(page,ids.coordinator).fill('Coordinator unsent draft')
  await page.evaluate(()=>(window as any).__openWorker())
  const workerEditor = editor(page, ids.worker)
  const workerDraft = 'Worker unsent draft'
  await workerEditor.fill(workerDraft)
  const worker=pane(page,ids.worker)
  const readEvidence = worker.locator('[data-testid="agent-evidence"][data-kind="read"]')
  const terminalResult = worker.locator('[data-band="delivered"],[data-band="verified"],[data-testid="agent-evidence"]')
  if(direction==='ltr'){
    await readEvidence.waitFor()
    await page.evaluate(()=>(window as any).__advance('running'))
  }
  await page.waitForFunction(id=>(window as any).__panels[id]?.isRunningAgent===true,ids.worker,{timeout:10000})
  // The active text composer offers Send while the owner's draft is present.
  const send = worker.getByTestId(PLAYLIST_TEST_IDS.send)
  await send.waitFor()
  assert.equal(await send.isEnabled(), true)
  assert.equal(await workerEditor.inputValue(), workerDraft)
  const actual = await page.evaluate(id => {
    const panel = (window as any).__panels[id]
    return { run: panel.desktopAgentProjection?.runId, running: panel.isRunningAgent }
  }, ids.worker)
  assert.equal(actual.running, true)
  assert.equal(actual.run,'run_owner_new','the native journal owns the active direct run')
  const stop = worker.getByTestId(PLAYLIST_TEST_IDS.stop)
  assert.equal(await stop.count(), 0, 'the draft owns the single composer action')
  await workerEditor.fill('')
  await stop.waitFor()
  assert.equal(await stop.isEnabled(), true, 'an empty editor exposes Stop for the active worker')
  await workerEditor.fill(workerDraft)
  await send.waitFor()
  assert.equal(await terminalResult.count(),0,'an old report or verification is not the new native turn')
  if(direction==='rtl'){
    const previous = await page.evaluate(id => (window as any).__panels[id].selectedWorkspace.updatedAt, ids.worker)
    await page.evaluate(()=>(window as any).__advance('running'))
    await page.waitForFunction(({ id, previous }) => {
      const updatedAt = (window as any).__panels[id]?.selectedWorkspace?.updatedAt
      return updatedAt !== undefined && updatedAt !== previous
    }, { id: ids.worker, previous })
    assert.equal(await terminalResult.count(),0,'the fresh persisted Idle DTO still cannot report completion during native work')
  }
  assert.deepEqual(await page.evaluate(()=>(window as any).__retainedBandControls()),{unable:'unverified',waiting:'queued',quota:'limit',failed:'sentBack'},'actual native activity retains actionable/non-terminal band contracts')
  await page.evaluate(()=>(window as any).__merge(true))
  await worker.locator('[data-testid="agent-merge"][data-merge="merged"]').waitFor()
  assert.equal(await terminalResult.count(),0)
  await page.evaluate(()=>(window as any).__merge(false))
  await page.evaluate(()=>(window as any).__advance('finished'))
  await page.waitForFunction(id=>(window as any).__panels[id]?.isRunningAgent===false,ids.worker,{timeout:10000})
  await worker.getByText('New owner result',{exact:true}).waitFor()
  assert.equal(await terminalResult.count(),0,'a new finished answer stays unverified')
  // A result that only reached the coordinator takes no row of its own (Maintainer, 13 Nov 2026).
  assert.equal(await worker.getByTestId('agent-band').count(),0,'a delivered result draws no status row')
  await page.evaluate(()=>(window as any).__advance('verified'))
  await readEvidence.waitFor()
  assert.equal(await workerEditor.inputValue(), workerDraft)
  assert.equal(await editor(page,ids.coordinator).inputValue(),'Coordinator unsent draft')
  assert.equal(await page.evaluate(id=>(window as any).__mounts[id],ids.worker),1)
  assert.equal(await page.evaluate(()=>(window as any).__requests.filter(r=>r.url.includes('/agent/runs')&&r.method!=='GET').length),0,'observation never admits or controls a native run; scoped draft persistence is separate')
  const writes=await page.evaluate(()=>(window as any).__requests.filter(r=>r.method!=='GET').map(r=>({method:r.method,path:new URL(r.url,location.href).pathname+(r.body?.action?`#${r.body.action}`:'')})))
  // Opening a conversation gets Undo ready: it copies files for later and starts nothing.
  const allowed=new Set(['POST /api/codevalanche/workspaces/ws1/agent-turns#prepare','POST /api/codevalanche-desktop/diagnostics/boot-timeline','PATCH /api/codevalanche/workspaces/ws1/studio-ui-state'])
  const unexpected=(rows:typeof writes)=>rows.filter(r=>!allowed.has(r.method+' '+r.path))
  assert.deepEqual(unexpected(writes),[],JSON.stringify(writes))
  assert.equal(unexpected([{method:'POST',path:'/api/codevalanche-desktop/agent/runs'},{method:'POST',path:'/api/codevalanche-desktop/agent/runs/run_owner_new/control'},{method:'PATCH',path:'/api/codevalanche/workspaces/foreign/studio-ui-state'},{method:'POST',path:'/api/codevalanche/workspaces/ws1/agent-turns#begin'},{method:'POST',path:'/api/codevalanche/workspaces/ws1/agent-turns'}]).length,5,'the exact fixture persistence allowance cannot authorize native effects or foreign writes')
  console.log('Observed isolated persistence paths',JSON.stringify(writes))
  assert.deepEqual(errors,[])
})

test('a different genuinely running worker does not hide an idle task report',async t=>{
  const{page,errors,ids}=await mount(t,{otherBusy:true})
  await page.evaluate(()=>(window as any).__openWorker())
  await editor(page,ids.worker).waitFor()
  await page.waitForFunction(id=>(window as any).__panels[id]?.isRunningAgent===true,ids.other,{timeout:10000})
  assert.equal(await editor(page,ids.other).inputValue(), '', 'the genuinely running worker has an empty editor')
  await pane(page,ids.other).getByTestId(PLAYLIST_TEST_IDS.stop).waitFor()
  assert.equal(await page.evaluate(id=>(window as any).__panels[id].isRunningAgent,ids.worker),false)
  // Its delivered report takes no row of its own (Maintainer, 13 Nov 2026); the worker stays idle.
  assert.equal(await pane(page,ids.worker).getByTestId('agent-band').count(),0)
  assert.equal(await pane(page,ids.worker).getByTestId(PLAYLIST_TEST_IDS.stop).count(),0)
  assert.deepEqual(errors,[])
})
