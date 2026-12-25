// A message sent into a running turn can be left without an answer: the engine waits a few seconds for the agent, then
// says it cannot tell ("Checking…" on the bubble), and the Studio asks again by itself. The person does not sit and
// watch: they open another conversation or another project, or close the app. The message must then reach the agent
// once -- inside the turn, or in the queue, never both -- and stay reachable while nobody can tell.
//
// The composer, the transcript, the saved outbox and Send are the real modules. The engine below gives the steer
// answers of http/runs/controls.rs and agent-control/src/steer.rs, field for field.
import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import test, { after, before, type TestContext } from "node:test"
import { chromium, type Browser, type BrowserContext, type Page } from "@playwright/test"
import { canonicalizeCodevalancheAgentPersistedJson as canonical } from "../../lib/agent/codevalancheAgentPersistedJson.ts"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const WORKSPACE = "workspace-fixture"
const CONVERSATION = "conversation-fixture"
const ORIGIN = "http://127.0.0.1:45119"
const RUNS = "/api/codevalanche-desktop/agent/runs"
const QUEUE = `/api/codevalanche/workspaces/${WORKSPACE}/prompt-queue`
const WORDS = "Rename the parser module."
const empty = "module.exports=new Proxy({__esModule:true},{get:(o,k)=>k in o?o[k]:()=>null});"

const buildScript = () => buildCodevalancheChromiumBundle({ stubsBySpec: {
  "next/navigation": "exports.useRouter=()=>({push(){},refresh(){},replace(){}});exports.useSearchParams=()=>new URLSearchParams();exports.usePathname=()=>'/studio';",
  "next/link": "const R=require('react');module.exports=p=>R.createElement('a',p,p.children);",
  "next/image": "const R=require('react');module.exports=p=>R.createElement('img',p);",
  "lucide-react": CODEVALANCHE_ICON_STUB,
  "@/app/studio/_components/CodevalancheStudioChatPanel": `const R=require('react');const Real=require('@/app/studio/_components/CodevalancheStudioChatPanel.tsx').CodevalancheStudioChatPanel;
    exports.CodevalancheStudioChatPanel=p=>{window.__panel=p;return R.createElement(Real,p)};`,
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
  import{writeStoredAppModelPreference}from'@/app/studio/_components/containers/studioComposerDraftStorage';
  window.codevalancheDesktop={enabled:true,source:'local-sidecar',platform:'windows'};
  const subject={tenantId:'tenant-fixture',userId:'owner-fixture'};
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
    return <div style={{display:'flex',flexDirection:'column',height:850,width:1200}}><AgentChatContainer key={workspace.id} composerDraftStorageSubject={subject} workspaces={[workspace]}
      selectedWorkspace={workspace} previewSession={null} workspaceModelPreference={null} selectedPath={null} intakeReport={null}
      agentLoopHistory={[]} activityLedger={null} latestReviewCompare={null} latestReviewRunId={null} latestWorkspaceSnapshotId={null} conversationId={view.conversationId}
      conversation={conversation} setError={()=>{}} children={()=>null}/></div>;
  }
  writeStoredAppModelPreference({modelId:models[0].id,reasoningEffort:null});
  refreshCodevalancheSession().then(()=>createRoot(document.getElementById('root')).render(<TooltipProvider><App/></TooltipProvider>));
` })

type Json = Record<string, any>
type Request = { path: string; query: Record<string, string>; method: string; body: Json | null }
/** What the engine can say about the message: no word from the agent yet, taken, refused, or no receipt at all. */
type Phase = "dispatching" | "accepted" | "refused" | "missing"

const sha256 = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex")

class Engine {
  run: Json | null = null
  /** The turns before it, over. */
  earlier: Json[] = []
  rows: Json[] = []
  drafts = new Map<string, Json>()
  phase: Phase = "dispatching"
  /** The sent message, and the receipt its first request claimed. */
  steer: { runId: string; id: string; words: string; at: string; attemptId: string } | null = null
  requests: Request[] = []
  /** Requests that could hand the message to the agent, over every launch. */
  delivers = 0
  /** Every message the engine was asked about, with its run. */
  asked = new Set<string>()
  /** Holds the answer to the next steer requests until the case lets it go. */
  slowSteer: Promise<void> | null = null
  /** The next steer request is applied, and its answer never arrives. */
  loseNextAnswer = false
  /** The queue takes no more messages. */
  queueFull = false
  private waiting: Array<{ matches: (request: Request) => boolean; done: () => void }> = []

  seen(matches: (request: Request) => boolean): Promise<void> {
    if (this.requests.some(matches)) return Promise.resolve()
    return new Promise(done => { this.waiting.push({ matches, done }) })
  }
  /** How often the agent gets these words: inside the live turn, and from the queue. */
  get delivered() { return { inTurn: this.phase === "accepted" && this.steer ? 1 : 0, queued: this.rows.filter(row => row.payload.body === WORDS).length } }
  entries(conversationId: string): Json[] {
    if (conversationId !== CONVERSATION || !this.run) return []
    const entry = (id: string, body: string, createdAt: string, relatedId: string | null = null, kind = "user") => ({ id, kind, title: kind === "user" ? "Prompt" : "Agent", body, relatedId,
      status: "success", changedPaths: [], changedFiles: [], changedFileDiffs: [], createdAt })
    return [...this.earlier, this.run].flatMap(({ runId, at, status, body: sent }) => [entry(`message:desktop-run-user:${runId}`, sent.acceptedPrompt, at, runId),
      ...(this.delivered.inTurn && this.steer!.runId === runId ? [entry(`message:desktop-run-steer:${runId}:${this.steer!.id}`, this.steer!.words, this.steer!.at)] : []),
      ...(status === "finished" ? [entry(`message:desktop-run-assistant:${runId}`, "The long task is done.", at, runId, "agent")] : [])])
  }
  /** The engine starts the next turn itself; the page that comes back is told which run is going. */
  startNext() {
    this.earlier.push(this.run!)
    this.run = { ...this.run!, runId: "run-2", at: new Date().toISOString(), status: "running", body: { ...this.run!.body, acceptedPrompt: "Next thing.", admissionKey: "admission-next" } }
  }
  private snapshot(conversationId: string): Json {
    return { workspaceId: WORKSPACE, conversationId, queueGeneration: "pqg_fixture", sequence: this.rows.length, rows: conversationId === CONVERSATION ? this.rows : [],
      claims: [], steering: [], dispatchPaused: false, migration: null, capabilities: { liveInterjection: true } }
  }
  private answerSteer(runId: string, body: Json): Json {
    if (body.action === "deliver") this.delivers++
    this.asked.add(`${runId} ${body.messageId}`)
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
      if (this.run && this.run.status !== "running") { this.earlier.push(this.run); this.run = null }
      return { live: this.run ??= { runId: `run-${this.earlier.length + 1}`, at: new Date().toISOString(), status: "running", body } }
    }
    if (path === RUNS) return { json: { ok: true, runs: [...this.earlier, ...(this.run ? [this.run] : [])].reverse().map(run => ({ runId: run.runId, workspaceId: WORKSPACE, conversationId: CONVERSATION,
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
const isSteer = (request: Request) => request.path.endsWith("/steer")

async function open(t: TestContext, engine: Engine, context: BrowserContext, storage: Record<string, string> | null = null) {
  const page = await context.newPage()
  page.setDefaultTimeout(10_000)
  await page.route("**/*.{svg,png}", route => route.fulfill({ contentType: "image/svg+xml", body: "<svg xmlns='http://www.w3.org/2000/svg'/>" }))
  await page.exposeFunction("__engine", async (request: Request) => {
    const answer = engine.handle(request)
    if (isSteer(request) && engine.loseNextAnswer) { engine.loseNextAnswer = false; return new Promise(() => {}) }
    if (isSteer(request)) await engine.slowSteer
    return answer
  })
  await page.addInitScript(start => { (window as any).__start = start }, { workspaceId: WORKSPACE, conversationId: CONVERSATION, entries: engine.entries(CONVERSATION) })
  if (storage) await page.addInitScript(saved => { localStorage.clear(); for (const key in saved) localStorage.setItem(key, saved[key]) }, storage)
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
/** A running turn, and a message sent into it that the engine cannot confirm. */
async function sendUnconfirmed(t: TestContext, answerLost = false) {
  const engine = new Engine(), context = await browser!.newContext({ viewport: { width: 1280, height: 900 } })
  t.after(() => context.close())
  const page = await open(t, engine, context)
  await page.evaluate(() => (window as any).__panel.onSelectNativePermission({ contractId: "codex", value: ":read-only", native: { permissions: ":read-only" } }))
  const olderStorage = await page.evaluate(() => ({ ...localStorage }))
  await editor(page).fill("Start the long task.")
  await editor(page).press("Enter")
  await page.waitForFunction(() => (window as any).__panel.desktopAgentProjection?.status === "running_external_agent")
  engine.loseNextAnswer = answerLost
  await editor(page).fill(WORDS)
  await editor(page).press("Enter")
  await engine.seen(isSteer)
  if (!answerLost) await page.getByText("Checking…").waitFor()
  return { engine, context, page, olderStorage }
}
type Scene = Awaited<ReturnType<typeof sendUnconfirmed>> & { t: TestContext }

const sendAgain = (page: Page) => page.getByTestId("codevalanche-mid-run-message-action")
const away = ({ page, engine }: Scene) => show(page, engine, "conversation-other")
const otherProject = ({ page, engine }: Scene) => show(page, engine, "conversation-other", "workspace-other")
const back = ({ page, engine }: Scene) => show(page, engine, CONVERSATION)
async function finishRun({ page, engine }: Scene) {
  engine.run!.status = "finished"
  await page.evaluate(run => (window as any).__finish(run), engine.run!)
}
const newerTurnShown = (page: Page) => page.waitForFunction(() => { const run = (window as any).__panel.desktopAgentProjection; return run?.runId === "run-2" && run.status === "running_external_agent" })
async function sendNext(page: Page) {
  await editor(page).fill("Next thing.")
  await editor(page).press("Enter")
  await newerTurnShown(page)
}
const turnOver = (page: Page) => page.waitForFunction(() => (window as any).__panel.desktopAgentProjection?.status === "finished")
/** The turn ends and the person's next message starts another one; until then the engine cannot tell about the first. */
async function nextTurn(scene: Scene) {
  const { page, engine } = scene, { phase } = engine
  engine.phase = "dispatching"
  await finishRun(scene)
  await turnOver(page)
  await sendNext(page)
  engine.phase = phase
  await back(scene)
}
/**
 * The app goes away with everything it had not saved, and is opened again at the same address
 * (desktop/src-tauri/src/proxy/origin.rs), so its storage is there. Two ways, as measured on 1.1.90:
 * - closed, or only the program killed: localStorage and IndexedDB keep everything;
 * - killed together with its browser component: IndexedDB keeps everything, localStorage returns to what it was
 *   some seconds earlier -- here, to before the turn started, so it does not know the run.
 */
type Closing = "closed" | "killed with its browser"
async function restart(scene: Scene, closing: Closing, status = "running") {
  const { engine } = scene
  await scene.page.close()
  engine.run!.status = status
  engine.requests = []
  scene.page = await open(scene.t, engine, scene.context, closing === "closed" ? null : scene.olderStorage)
}

type Way = [string, (scene: Scene) => Promise<void>]
const ways: Way[] = [
  ["stays", async s => pass(s.page, 60)],
  ["stays while the turn ends", async s => { await finishRun(s); await pass(s.page, 60) }],
  ["opens another conversation for a moment", async s => { await away(s); await pass(s.page, 14); await back(s); await pass(s.page, 60) }],
  ["opens another conversation until every check is spent", async s => { await away(s); await pass(s.page, 70); await back(s); await pass(s.page, 3) }],
  ["opens another conversation and the turn ends", async s => { await away(s); await pass(s.page, 1); await finishRun(s); await pass(s.page, 14); await back(s); await pass(s.page, 60) }],
  ["opens another project for a moment", async s => { await otherProject(s); await pass(s.page, 14); await back(s); await pass(s.page, 60) }],
  ["opens another project until every check is spent", async s => { await otherProject(s); await pass(s.page, 70); await back(s); await pass(s.page, 3) }],
  // The agent goes with the app, or its turn was over already. Not covered, a known limit: killed with its browser
  // seconds after the turn finished. The older localStorage no longer leads the page to that turn, so it has no turn
  // at all to ask from, and the kept message shows only once a newer one runs (below).
  ...([["closed", "interrupted"], ["closed", "finished"], ["killed with its browser", "interrupted"]] as const).flatMap(([closing, status]): Way[] => [
    [`has the app ${closing} at once, the turn ${status}`, async s => { await restart(s, closing, status); await pass(s.page, 60) }],
    [`has the app ${closing} twice from another conversation, the turn ${status}`, async s => { await away(s); await pass(s.page, 14); await restart(s, closing, status); await pass(s.page, 3); await restart(s, closing, status); await pass(s.page, 60) }],
  ]),
]
// A message is often refused because its turn just ended, and what waited then starts the next one at once.
ways.push(
  ["stays and a newer turn starts", async s => { await nextTurn(s); await pass(s.page, 60) }],
  ["comes back and starts a newer turn", async s => { await away(s); await pass(s.page, 1); await finishRun(s); await pass(s.page, 70); await back(s); await turnOver(s.page); await sendNext(s.page); await back(s); await pass(s.page, 60) }],
  ["opens another conversation and the engine starts a newer turn", async s => {
    await away(s); await pass(s.page, 1); await finishRun(s); await pass(s.page, 1); s.engine.startNext()
    await pass(s.page, 70); await back(s); await pass(s.page, 5); await newerTurnShown(s.page); await pass(s.page, 60)
  }],
  ["has the app killed with its browser, the turn finished, and starts a newer turn", async s => { await restart(s, "killed with its browser", "finished"); await pass(s.page, 3); await sendNext(s.page); await pass(s.page, 60) }],
  ["starts a newer turn, then opens another conversation", async s => { await nextTurn(s); await away(s); await pass(s.page, 70); await back(s); await pass(s.page, 3) }],
  ["starts a newer turn, then opens another project", async s => { await nextTurn(s); await otherProject(s); await pass(s.page, 70); await back(s); await pass(s.page, 3) }],
  ...(["interrupted", "finished"] as const).map((status): Way => [`starts a newer turn, then has the app closed twice, that turn ${status}`,
    async s => { await nextTurn(s); await restart(s, "closed", status); await pass(s.page, 3); await restart(s, "closed", status); await pass(s.page, 60) }]),
)
const CASE = { timeout: 60_000 }

for (const [way, go] of ways) {
  test(`delivered after all, the person ${way}: the agent gets it once`, CASE, async t => {
    const scene = { ...(await sendUnconfirmed(t)), t }
    scene.engine.phase = "accepted"
    await go(scene)
    assert.deepEqual(scene.engine.delivered, { inTurn: 1, queued: 0 })
    assert.equal(await scene.page.getByText(WORDS).count(), 1)
    assert.equal(await sendAgain(scene.page).count(), 0)
  })
  test(`refused after all, the person ${way}: queued once, with at most one click`, CASE, async t => {
    const scene = { ...(await sendUnconfirmed(t)), t }
    scene.engine.phase = "refused"
    await go(scene)
    if (scene.engine.delivered.queued === 0) {
      await sendAgain(scene.page).click()
      await pass(scene.page, 1)
    }
    await pass(scene.page, 60)
    assert.deepEqual(scene.engine.delivered, { inTurn: 0, queued: 1 })
    assert.equal(await sendAgain(scene.page).count(), 0)
  })
  // Known limit: the bubble stays and asks again, and never sends the words by itself.
  for (const phase of ["dispatching", "missing"] as const) test(`never known (${phase}), the person ${way}: it stays on screen and is not sent twice`, CASE, async t => {
    const scene = { ...(await sendUnconfirmed(t)), t }
    scene.engine.phase = phase
    await go(scene)
    assert.deepEqual(scene.engine.delivered, { inTurn: 0, queued: 0 })
    await scene.page.locator("[data-mid-run-phase=checking]", { hasText: WORDS }).waitFor()
    assert.equal(scene.engine.delivers, 1)
  })
}

/** Back in the conversation with every check spent: the bubble offers Send again. */
async function offered(t: TestContext) {
  const scene = { ...(await sendUnconfirmed(t)), t }
  await away(scene)
  await pass(scene.page, 70)
  await back(scene)
  await sendAgain(scene.page).waitFor()
  await scene.page.getByText("Not confirmed yet.").waitFor()
  return scene
}
function holdAnswers(engine: Engine) {
  let release = () => {}
  engine.slowSteer = new Promise(done => { release = done })
  engine.requests = []
  return release
}
for (const phase of ["accepted", "refused"] as const) {
  const once = phase === "accepted" ? { inTurn: 1, queued: 0 } : { inTurn: 0, queued: 1 }
  test(`${phase}: a fast double click on Send again counts once`, CASE, async t => {
    const { page, engine } = await offered(t)
    engine.phase = phase
    await sendAgain(page).evaluate(button => { (button as HTMLElement).click(); (button as HTMLElement).click() })
    await pass(page, 70)
    assert.deepEqual(engine.delivered, once)
    assert.equal(await sendAgain(page).count(), 0)
  })
  test(`${phase}: a click while the first answer is on its way counts once`, CASE, async t => {
    const { page, engine } = await offered(t)
    engine.phase = phase
    const release = holdAnswers(engine), button = await sendAgain(page).elementHandle()
    await button!.evaluate(node => (node as HTMLElement).click())
    await engine.seen(isSteer)
    await button!.evaluate(node => (node as HTMLElement).click())
    await pass(page, 3)
    release()
    await pass(page, 70)
    assert.deepEqual(engine.delivered, once)
    assert.equal(await sendAgain(page).count(), 0)
  })
  for (const together of [false, true]) test(`${phase}: a click in each of two windows${together ? ", the second before the first is answered," : ""} counts once`, CASE, async t => {
    const { page, engine, context } = await offered(t)
    const other = await open(t, engine, context)
    await sendAgain(other).waitFor()
    engine.phase = phase
    const release = together ? holdAnswers(engine) : () => {}
    await sendAgain(page).click()
    if (together) await engine.seen(isSteer)
    else await pass(page, 2)
    await sendAgain(other).click()
    await pass(page, 2)
    release()
    await pass(page, 70)
    await pass(other, 1)
    assert.deepEqual(engine.delivered, once)
  })
}

/** Another window has the message: the words can still be read and copied, the row says to check the queue, nothing to press. */
async function takenOver(page: Page) {
  const row = page.locator("[data-mid-run-phase]", { hasText: "We could not confirm your message was queued. Check the queue before sending it again." })
  await row.waitFor()
  assert.equal(await row.getByText(WORDS).count(), 1)
  assert.equal(await sendAgain(page).count(), 0)
  assert.equal(await row.getByText(WORDS).evaluate(words => {
    const range = document.createRange(), selection = getSelection()!
    range.selectNodeContents(words); selection.removeAllRanges(); selection.addRange(range)
    return selection.toString().trim()
  }), WORDS)
}
// The first window's request hangs for its whole time limit; meanwhile the person opens a second one.
for (const early of [true, false]) test(`the first answer never comes and Send again is pressed in a second window, the refusal ${early ? "there from the start" : "known later"}: queued once`, CASE, async t => {
  const { page, engine, context } = await sendUnconfirmed(t, true)
  if (early) engine.phase = "refused"
  const other = await open(t, engine, context)
  await sendAgain(other).waitFor()
  engine.phase = "refused"
  await sendAgain(other).click()
  // It waits for the first window: the message is on its way again, with nothing left to press.
  await pass(other, 3)
  assert.equal(await other.getByText(WORDS).count(), 1)
  assert.equal(await sendAgain(other).count(), 0)
  assert.equal(engine.delivered.queued, 0)
  await pass(page, 25)
  // Which window goes first depends on when the lock between them is given over, which no page clock drives.
  for (let turn = 0; turn < 60 && engine.delivered.queued === 0; turn++) { await pass(other, 2); await pass(page, 2) }
  await pass(other, 5)
  await pass(page, 5)
  assert.deepEqual(engine.delivered, { inTurn: 0, queued: 1 })
  assert.equal(await sendAgain(page).count(), 0)
  await takenOver(other)
})
test("the first window is closed while its request hangs: Send again in the second one goes on at once", CASE, async t => {
  const { page, engine, context } = await sendUnconfirmed(t, true)
  const other = await open(t, engine, context)
  await sendAgain(other).waitFor()
  engine.phase = "refused"
  await sendAgain(other).click()
  await pass(other, 1)
  assert.equal(engine.delivered.queued, 0)
  await page.close()
  await pass(other, 2)
  // The browser tells the second window of the closed one in its own time, not in the page's.
  await engine.seen(request => request.path === QUEUE && request.body?.kind === "enqueue")
  assert.deepEqual(engine.delivered, { inTurn: 0, queued: 1 })
})

for (const [what, queueFull, elsewhere] of [["queued it", false, false], ["was told the queue is full", true, false], ["queued it while this one had another conversation open", false, true]] as const) {
  test(`another window ${what}: Send again here says to check the queue, once and for good`, CASE, async t => {
    const scene = await offered(t), { page, engine, context } = scene, other = { ...scene, page: await open(t, engine, context) }
    await sendAgain(other.page).waitFor()
    if (elsewhere) await away(other)
    engine.phase = "refused"
    engine.queueFull = queueFull
    await sendAgain(page).click()
    await pass(page, 2)
    if (queueFull) await page.getByText("Didn't get through.").waitFor()
    if (elsewhere) { await back(other); await pass(other.page, 2) }
    await sendAgain(other.page).click()
    await pass(other.page, 2)
    await takenOver(other.page)
    await away(other); await pass(other.page, 70); await back(other); await pass(other.page, 3)
    await takenOver(other.page)
    assert.deepEqual(engine.delivered, { inTurn: 0, queued: queueFull ? 0 : 1 })
    assert.equal(engine.delivers, 1)
  })
}
test("another window queued it while this one was still checking by itself: it says so without a click", CASE, async t => {
  const { page, engine, context } = await sendUnconfirmed(t)
  const other = await open(t, engine, context)
  await sendAgain(other).waitFor()
  engine.phase = "refused"
  const release = holdAnswers(engine)
  await sendAgain(other).click()
  await engine.seen(isSteer)
  await pass(page, 3)
  release()
  await pass(other, 2)
  await pass(page, 60)
  assert.deepEqual(engine.delivered, { inTurn: 0, queued: 1 })
  await takenOver(page)
})
