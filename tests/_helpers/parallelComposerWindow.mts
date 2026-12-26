import { createHash, randomUUID } from "node:crypto"
import { canonicalizeCodevalancheAgentPersistedJson as canonical } from "../../lib/agent/codevalancheAgentPersistedJson.ts"
import { after, before, type TestContext } from "node:test"
import { chromium, type Browser, type BrowserContext, type Page } from "@playwright/test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "./codevalancheChromiumComponentBundle.mts"

const WORKSPACE = "workspace-fixture"
const CONVERSATION = "conversation-fixture"
const ORIGIN = "http://127.0.0.1:45119"
const RUNS = "/api/codevalanche-desktop/agent/runs"
const QUEUE = `/api/codevalanche/workspaces/${WORKSPACE}/prompt-queue`
const WORDS = "Rename the parser module."
const workerId = "worker-fixture"
const empty = "module.exports=new Proxy({__esModule:true},{get:(o,k)=>k in o?o[k]:()=>null});"

const buildScript = () => buildCodevalancheChromiumBundle({ stubsBySpec: {
  "next/navigation": "exports.useRouter=()=>({push(){},refresh(){},replace(){}});exports.useSearchParams=()=>new URLSearchParams();exports.usePathname=()=>'/studio';",
  "next/link": "const R=require('react');module.exports=p=>R.createElement('a',p,p.children);",
  "next/image": "const R=require('react');module.exports=p=>R.createElement('img',p);",
  "lucide-react": CODEVALANCHE_ICON_STUB,
  "@/app/studio/_components/CodevalancheStudioChatPanel": `const R=require('react');const Real=require('@/app/studio/_components/CodevalancheStudioChatPanel.tsx').CodevalancheStudioChatPanel;
    exports.CodevalancheStudioChatPanel=p=>{
      if(p.conversationId==='${workerId}')window.__workerPanel=p;else window.__panel=p;
      return R.createElement(Real,p)
    };`,
}, stubsByModule: {
  "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB + "\ntranslator.has=key=>key in COPY;",
  "app/studio/_components/CodevalancheStudioComposerAnnotationChips": empty,
  "app/studio/_components/CodevalancheStudioComposerFigmaChip": empty,
  "app/studio/_components/CodevalancheAgentHandoff": empty,
}, entry: `
  import React from 'react';import{createRoot}from'react-dom/client';
  import{AgentChatContainer}from'@/app/studio/_components/containers/AgentChatContainer';
  import{TooltipProvider}from'@/components/ui/tooltip';
  import{refreshCodevalancheSession}from'@/lib/codevalanche/session/codevalancheSessionStore';
  import{replayCodevalancheAgentRunState as replay}from'@/lib/agent/codevalancheAgentRunStateReducer';
  import{writeStoredAppModelPreference,readStoredComposerRunDraftState}from'@/app/studio/_components/containers/studioComposerDraftStorage';
  import{deliverPullRequestFixToConversation}from'@/app/studio/_components/codevalancheStudioPullRequestFixDelivery';
  window.codevalancheDesktop={enabled:true,source:'local-sidecar',platform:'windows'};
  const subject={tenantId:'tenant-fixture',userId:'owner-fixture'};
  window.__readDraft=id=>readStoredComposerRunDraftState(subject,'workspace-fixture',id,'fixture-revision')?.draft;
  window.__fix=(conversationId,prompt)=>deliverPullRequestFixToConversation({
    workspaceId:'workspace-fixture',conversationId,prompt,pullRequestNumber:7,
    navigate:(_,id)=>window.__show({conversationId:id,entries:[]})});
  window.__savedBody=id=>readStoredComposerRunDraftState(subject,window.__start.workspaceId,id,'')?.draft.body??'';
  const workspaceOf=id=>({id,tenantId:subject.tenantId,ownerId:subject.userId,name:id,rootDir:'C:/isolated/'+id,slug:id,templateId:'general_code_project',createdAt:'2026-11-13T00:00:00Z',updatedAt:'2026-11-13T00:00:00Z',gitInitialized:false,latestCommitSha:null,projectContextId:null});
  const choice={connectionId:'codex-fixture',driverId:'codex',modelId:'gpt-6.1-terra',harnessId:'codex'};
  const models=[{id:'codex:gpt-6.1-terra',label:'GPT 6.1 Terra',provider:'codex',providerId:'codex',providerStatus:'ready',isDefault:true,modelChoice:choice,harnessAvailability:[{harnessId:'codex',executable:true,reason:null}]}];
  const encoder=new TextEncoder(),frame=(kind,data)=>encoder.encode('event: '+kind+'\\ndata: '+JSON.stringify(data)+'\\n\\n');
  const EVENTS={'content-type':'text/event-stream'};
  /** The run's journal as the engine keeps it, from what was admitted. */
  function journal({runId,at,status,body}){
    const record=(seq,kind,payload)=>({v:1,runId,seq,ts:at,kind,payloadV:1,payload});
    const tool={toolCallId:'external_'+runId,capabilityId:'external_agent.run',providerId:'external-agent'};
    return [record(1,'run.started',{actor:{id:subject.userId,kind:'local_user'},workspace:body.workspace,engine:body.engine,permissionSnapshot:[],runtimeContractVersion:1,
      nativeRunBinding:{generation:'d3dd392b-c78d-4c01-b5ff-d72908b87209',operationId:'operation-'+runId,journalLogId:'log-'+runId,runId,tenantId:subject.tenantId,userId:subject.userId,
        workspaceId:body.workspace.id,conversationId:body.workspace.conversationId,origin:'studio',admissionRequestId:body.admissionKey,requestSha256:'a'.repeat(64)}}),
      record(2,'tool.requested',{...tool,cancelPolicy:'boundary_only',input:{prompt:body.acceptedPrompt}}),record(3,'tool.started',tool),
      ...(status==='finished'?[record(4,'run.finished',{reason:'completed'})]:[])];
  }
  const live=new Map();
  window.__finish=run=>{const stream=live.get(run.runId);if(!stream)return;live.delete(run.runId);stream.enqueue(frame('agent_event',journal(run).at(-1)));stream.close()};
  function liveRun(run){
    const {runId,body}=run,events=journal(run);
    const receipt={ok:true,runId,requestId:'request',incidentId:body.incidentId,state:replay(events.slice(0,1)),stateSeq:1,decisionVersion:1,
      receipt:{received:true,runId,admissionKey:body.admissionKey,workspaceId:body.workspace.id,conversationId:body.workspace.conversationId}};
    const decisions={runId,stateSeq:events.length,decisions:{status:'running',cancelRequested:false,pendingApprovalIds:[],requestedApprovalToolIds:[],planId:null,
      runningExternalToolCallId:'external_'+runId,activeTool:null,question:null}};
    return new Response(new ReadableStream({start(stream){live.set(runId,stream);
      stream.enqueue(frame('send_receipt',receipt));events.forEach(e=>stream.enqueue(frame('agent_event',e)));stream.enqueue(frame('run_decisions',decisions))}}),{headers:EVENTS});
  }
  AbortSignal.timeout=ms=>{const aborter=new AbortController();setTimeout(()=>aborter.abort(new DOMException('timed out','TimeoutError')),ms);return aborter.signal}; // on the page's own clock
  window.fetch=async(url,init={})=>{
    const u=new URL(String(url),location.href),method=init.method||'GET';let body=null;try{body=JSON.parse(init.body)}catch{}
    const answer=await Promise.race([window.__engine({path:u.pathname,query:Object.fromEntries(u.searchParams),method,body}),new Promise((_,lost)=>init.signal?.addEventListener('abort',()=>lost(init.signal.reason)))]);
    if(answer.live)return liveRun(answer.live);
    if(answer.journal){const {runId,status}=answer.journal,events=journal(answer.journal),state=replay(events);return Response.json({ok:true,runId,state:status==='interrupted'?{...state,status}:state,events})}
    if(answer.models)return Response.json({ok:true,models,defaultModelId:models[0].id,connections:[],configuredConnectionInventory:{entries:[]}});
    if(u.pathname.endsWith('/stream'))return new Response(new ReadableStream({start(){}}),{headers:EVENTS});
    return Response.json(answer.json,{status:answer.status??200});
  };
  function App(){
    const [view,setView]=React.useState(window.__start);
    window.__show=next=>setView(current=>({...current,...next}));
    React.useEffect(()=>{window.__ready=true},[]);
    const workspace=workspaceOf(view.workspaceId);
    const conversation={workspaceId:workspace.id,workspaceName:'Fixture',entries:view.entries,entryTotal:view.entries.length,promptPresets:[],generatedAt:new Date().toISOString(),
      modelId:models[0].id,modelPreference:{modelChoice:choice,reasoningEffort:null},permissionMode:null,goals:[]};
    // Keyed like the shell: the same container across conversations, a new one for another project.
    const pane={display:'flex',flexDirection:'column',height:view.worker?400:850,width:1200};
    return <><div style={pane}><AgentChatContainer key={workspace.id} composerDraftStorageSubject={subject} workspaces={[workspace]}
      selectedWorkspace={workspace} previewSession={null} workspaceModelPreference={null} selectedPath={null} intakeReport={null}
      agentLoopHistory={[]} activityLedger={null} latestReviewCompare={null} latestReviewRunId={null} latestWorkspaceSnapshotId={null} conversationId={view.conversationId}
      conversation={conversation} setError={()=>{}} children={()=>null}/></div>
      {view.worker && <div style={pane}><AgentChatContainer key={view.worker} composerDraftStorageSubject={subject} workspaces={[workspace]}
        selectedWorkspace={workspace} previewSession={null} workspaceModelPreference={null} selectedPath={null} intakeReport={null}
        agentLoopHistory={[]} activityLedger={null} latestReviewCompare={null} latestReviewRunId={null} latestWorkspaceSnapshotId={null}
        conversationId={view.worker} preserveConversationModelChoice conversation={{...conversation,entries:[],entryTotal:0}}
        setError={()=>{}} children={()=>null}/></div>}</>;
  }
  writeStoredAppModelPreference({modelId:models[0].id,reasoningEffort:null});
  refreshCodevalancheSession().then(()=>createRoot(document.getElementById('root')).render(<TooltipProvider><App/></TooltipProvider>));
` })

type Json = Record<string, any>
type Request = { path: string; query: Record<string, string>; method: string; body: Json | null }
type Phase = "dispatching" | "accepted" | "refused" | "missing"

const sha256 = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex")

class Engine {
  queueFull = false
  phase: Phase = "dispatching"
  steer: { runId: string; id: string; words: string; at: string; attemptId: string } | null = null
  refuseStart = false
  run: Json | null = null
  /** The turns before it, over. */
  earlier: Json[] = []
  rows: Json[] = []
  drafts = new Map<string, Json>()
  requests: Request[] = []
  delivers = 0
  private waiting: Array<{ matches: (request: Request) => boolean; done: () => void }> = []

  seen(matches: (request: Request) => boolean): Promise<void> {
    if (this.requests.some(matches)) return Promise.resolve()
    return new Promise(done => { this.waiting.push({ matches, done }) })
  }
  entries(conversationId: string): Json[] {
    if (conversationId !== CONVERSATION || !this.run) return []
    const entry = (id: string, body: string, createdAt: string, relatedId: string | null = null, kind = "user") => ({ id, kind, title: kind === "user" ? "Prompt" : "Agent", body, relatedId,
      status: "success", changedPaths: [], changedFiles: [], changedFileDiffs: [], createdAt })
    return [...this.earlier, this.run].flatMap(({ runId, at, status, body: sent }) => [entry(`message:desktop-run-user:${runId}`, sent.acceptedPrompt, at, runId),
      ...(status === "finished" ? [entry(`message:desktop-run-assistant:${runId}`, "The long task is done.", at, runId, "agent")] : [])])
  }
  private snapshot(conversationId: string): Json {
    return { workspaceId: WORKSPACE, conversationId, queueGeneration: "pqg_fixture", sequence: this.rows.length, rows: conversationId === CONVERSATION ? this.rows : [],
      claims: [], steering: [], dispatchPaused: false, migration: null, capabilities: { liveInterjection: true } }
  }
  private answerSteer(runId: string, body: Json): Json {
    if (body.action === "deliver") this.delivers++
    this.steer ??= { runId, id: body.messageId, words: body.message, at: new Date().toISOString(), attemptId: randomUUID() }
    const { at, attemptId } = this.steer, { phase } = this
    const scope = { tenantId: "tenant-fixture", userId: "owner-fixture", workspaceId: WORKSPACE, conversationId: CONVERSATION, runId, intentId: body.messageId }
    const receipt = { format: "codevalanche.steer_receipt.v1", scope, key: sha256(scope), message: body.message, materials: body.materials,
      bodySha256: sha256({ message: body.message, materials: body.materials }), attemptId, phase, createdAt: at, projection: phase === "accepted" ? "complete" : "pending",
      native: phase === "accepted" ? { harnessId: "codex", acceptedAt: at } : null, refusal: phase === "refused" ? "run_not_live" : null }
    const ok = phase === "accepted"
    return { status: ok ? 200 : phase === "refused" ? 409 : 503, json: { ok, runId, messageId: `desktop-run-steer:${runId}:${body.messageId}`, createdAt: at,
      ...(ok ? {} : { error: phase === "refused" ? "steer_run_not_live" : "steer_delivery_indeterminate" }), ...(phase === "missing" ? {} : { receipt }) } }
  }
  private answer({ path, query, method, body }: Request): Json {
    if (path.endsWith("/chat-attachments") && method === "POST" && body) {
      return { json: { ok: true, attachment: { id: "att_fixture", batchId: body.batchId, fileName: body.fileName,
        mimeType: body.mimeType, sizeBytes: 5, kind: "document" } } }
    }
    if (path === "/api/codevalanche/auth/session") return { json: { ok: true, session: { tenantId: "tenant-fixture", userId: "owner-fixture" } } }
    if (path === "/api/codevalanche-desktop/models") return { models: true }
    if (path === "/api/codevalanche-desktop/permissions") return { json: { ok: true, harnessId: query.harnessId, providerSupported: true,
      profiles: [":read-only", ":danger-full-access"].map(id => ({ id, label: id, description: id, allowed: true, native: { permissions: id } })) } }
    if (path.endsWith("/studio-ui-state")) {
      const id = body?.conversationId ?? query.conversationId, key = path + id
      if (method === "PATCH" && body?.composerDraft) {
        if (body.composerDraft.body.trim()) this.drafts.set(key, body.composerDraft)
        else this.drafts.delete(key)
      }
      const draft = this.drafts.get(key)
      return { json: { ok: true, workspaceId: path.split("/")[4], composerDrafts: draft ? { [id]: draft } : {}, draftRevision: draft ? `draft:${draft.updatedAt}` : null } }
    }
    if (path === QUEUE) {
      const now = new Date().toISOString()
      if (body?.kind === "enqueue" && this.queueFull) return { status: 422, json: { ok: false, reason: "queue_full" } }
      if (body?.kind === "enqueue" && !this.rows.some(row => row.idempotencyKey === body.idempotencyKey)) this.rows.push({ rowId: `pqr_${this.rows.length + 1}`,
        revision: 1, snapshotSha256: "a".repeat(64), actor: "owner-fixture", createdAt: now, updatedAt: now, idempotencyKey: body.idempotencyKey, payload: body.payload })
      return { json: { ok: true, snapshot: this.snapshot(body?.conversationId ?? query.conversationId) } }
    }
    if (path.endsWith("/harness-turn") && this.earlier.length && this.run?.status === "running") return { json: { ok: true, kept: false, running: true, runId: this.run.runId } }
    if (path === RUNS && method === "POST" && body) {
      if (this.refuseStart) return { status: 422, json: { ok: false, error: "fixture_refusal" } }
      if (this.run && this.run.status !== "running") { this.earlier.push(this.run); this.run = null }
      return { live: this.run ??= { runId: `run-${this.earlier.length + 1}`, at: new Date().toISOString(), status: "running", body } }
    }
    if (path === RUNS) return { json: { ok: true, runs: [...this.earlier, ...(this.run ? [this.run] : [])].reverse().map(run => ({ runId: run.runId, workspaceId: WORKSPACE, conversationId: run.body.workspace.conversationId,
      status: run.status === "running" ? "running_external_agent" : run.status, lastSeq: run.status === "finished" ? 4 : 3, lastTs: run.at })) } }
    const run = /\/agent\/runs\/([^/]+)\/(steer|events)$/u.exec(path)
    if (run?.[2] === "steer" && body) return this.answerSteer(run[1], body)
    if (run?.[2] === "events" && this.run) return { journal: this.earlier.find(({ runId }) => runId === run[1]) ?? this.run }
    return { json: { ok: true, goals: [], entries: [], runs: [], presets: [], plan: [], requests: [], state: null } }
  }
  handle(request: Request): Json {
    this.requests.push(request)
    const answer = this.answer(request)
    this.waiting = this.waiting.filter(wait => { if (!wait.matches(request)) return true; wait.done(); return false })
    return answer
  }
}

let script = ""
let browser: Browser | undefined
before(async () => { script = await buildScript(); browser = await chromium.launch({ headless: true }) })
after(async () => { await browser?.close() })

const editor = (page: Page) => page.locator("textarea[aria-haspopup=listbox]")

async function open(t: TestContext, engine: Engine, context: BrowserContext) {
  const page = await context.newPage()
  page.setDefaultTimeout(10_000)
  await page.route("**/*.{svg,png}", route => route.fulfill({ contentType: "image/svg+xml", body: "<svg xmlns='http://www.w3.org/2000/svg'/>" }))
  await page.exposeFunction("__engine", (request: Request) => engine.handle(request))
  await page.addInitScript(start => { (window as any).__start = start }, { workspaceId: WORKSPACE, conversationId: CONVERSATION, entries: engine.entries(CONVERSATION) })
  await openCodevalancheChromiumBundle(t, script, { page, origin: ORIGIN, fakeClock: true })
  await page.waitForFunction(() => (window as any).__panel?.nativePermissionPolicyReady && (window as any).__panel.chatModelsStatus !== "loading")
  return page
}
/** The app's own time, second by second, with the engine answering in between. */
async function pass(page: Page, seconds: number) {
  for (let second = 0; second < seconds; second++) { await page.clock.runFor(1_000); await page.evaluate(() => 0) }
}
async function show(page: Page, engine: Engine, conversationId: string, workspaceId = WORKSPACE) {
  await page.evaluate(view => (window as any).__show(view), { workspaceId, conversationId, entries: engine.entries(conversationId) })
  await page.evaluate(() => 0)
}


export { browser, Engine, open, editor, show, pass, workerId, WORKSPACE, CONVERSATION, RUNS, QUEUE, WORDS, type Json }
