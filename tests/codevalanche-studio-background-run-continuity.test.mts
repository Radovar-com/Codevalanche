import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import ts from "typescript"
import { sendCodevalancheAgentApprovalAnswer } from "../app/studio/_components/containers/agentChatHumanAnswerSend.ts"
import { resolveCodevalancheDesktopStudioWorkspaceRoot } from "../lib/desktop/codevalancheDesktopStudioWorkspace.ts"
import { resolveAgentChatRunActivity } from "../app/studio/_components/containers/agentChatRunActivity.ts"
import { buildAgentChatDesktopRunOpenRestoreKey, isAgentChatRunHydrationTerminalStatus } from "../app/studio/_components/containers/agentChatInterruptedRunHydration.ts"
import { readCodevalancheAgentStudioLifecycleStatus } from "../lib/agent/codevalancheAgentRunStatusTable.ts"
import { createCodevalancheAgentStudioRunEventLedger } from "../lib/agent/codevalancheAgentStudioRunLedger.ts"
import {
  clearStoredDesktopAgentRunId,
  readDesktopAgentRunIdFromUrl,
  readStoredDesktopAgentRunId,
  shouldRestoreCodevalancheDesktopAgentProjection,
  writeStoredDesktopAgentRunId,
} from "../app/studio/_components/containers/codevalancheDesktopAgentRunStorage.ts"
import { requiresCodevalancheNativePermissionSelection } from "../lib/ai/codevalancheNativePermission.ts"
import {runAgentChatDesktopProtocolLifecycle} from "../app/studio/_components/containers/agentChatDesktopProtocolRunLifecycle.ts"
import {createStudioActiveRunRegistry,createStudioRunAuthorityFence} from "../app/studio/_components/containers/useStudioRunController.ts"
import { reportAgentChatRunOutcome, type AgentChatSendAdmissionReceipt } from "../app/studio/_components/containers/agentChatRunReceipts.ts"
// Lot E — E2 (B-2): the follower's cadence is read from its constant (5 s since the poll law; it was 3 s).
import {AGENT_CHAT_DESKTOP_RUN_FOLLOW_INTERVAL_MS} from "../app/studio/_components/containers/agentChatDesktopRunFollow.ts"
// Lot E — E1 (R2 S1a, S1b): the Studio's run-end settlement moved out of the chat container.
import {createAgentChatQueueClaimLedger,createAgentChatQueueSettlement,type AgentChatQueueSettlementPorts} from "../app/studio/_components/containers/agentChatQueueSettlement.ts"
import {createInitialStudioState,studioReducer} from "../app/studio/_state/studioReducer.ts"
import { createEmptyCodevalancheChatKernelState as createEmptyCodevalancheAgentRunState } from "../lib/agent/codevalancheAgentRunStateHelpers.ts"
import {buildCodevalancheAgentStudioProjection} from "../lib/agent/codevalancheAgentStudioProjection.ts"
import {isStudioConversationChatContinuationAuthorityCurrent} from "../app/studio/_components/containers/useStudioConversationChatStates.ts"
import { clearAgentChatSubmittedComposerDraft } from "../app/studio/_components/containers/agentChatSubmittedDraftRestore.ts"
import { buildStudioChatComposerDraft, readStoredComposerDraftState, writeStoredComposerDraftState } from "../app/studio/_components/containers/studioComposerDraftStorage.ts"

const A="workspace:A", B="workspace:B"
const ticket={workspaceId:"workspace",conversationKey:A,modelAuthorityIdentity:"account:workspace",modelAuthorityEpoch:"account:workspace:1"}
const context={workspaceId:"workspace",conversationId:"A",conversationKey:A,selectedPath:null,projectContext:null}
const modelChoice={driverId:"codex",connectionId:"account-original",modelId:"model-original",harnessId:"codex"}
const permission={contractId:"codex",value:"workspace",native:{permissions:"workspace"}}
const draft={id:"A1",conversationId:"A",body:"Keep these exact words.\nIncluding this line.",createdAt:new Date().toISOString(),attachments:[],attachmentBatchId:"batch-A1",workspaceRevision:"revision",modelId:"codex:model-original",modelChoice,nativePermission:permission,reasoningEffort:"high",mode:"chat"}
const queued={...draft,queuePayloadVersion:2,id:"A2",body:"Queued second message, unchanged.",attachmentBatchId:"batch-A2"}

function eventsResponse(status:"running"|"approval"|"finished"|"failed"){
  const state={...createEmptyCodevalancheAgentRunState(),runId:"run-A1",status:status==="finished"||status==="failed"?status:"running",failedReason:status==="failed"?"The fixture run failed":null,pendingApprovalIds:status==="approval"?["approval_remote_execute"]:[],toolCalls:status==="finished"?[{toolCallId:"external-1",capabilityId:"external_agent.run",status:"resolved",input:{},output:{assistantMessage:"Complete answer A."}}]:[]}
  const events=[{v:1,runId:"run-A1",seq:1,ts:"2026-09-07T10:00:00.000Z",kind:"run.started",payloadV:1,payload:{}}]
  return {ok:true,requestId:"read",runId:"run-A1",state,events}
}

async function loadQueueController(bindings:Record<string,unknown>){
  // `isRunModelAuthorityCurrent` is no longer a container closure: the run
  // controller's authority fence owns it (Lot 7A.1), so it arrives as a binding
  // built from the shipped factory instead of being sliced out of the file.
  // Lot E — E1 (R2 S1a): reportRunOutcome moved out of the chat container into its
  // settlement module, and these bindings are its ports. They never held a pause:
  // a failed followed run reached the pause, and the missing name threw inside its
  // `try` and became a notice. The stand-in throws the same way, so nothing changes.
  const {reportRunOutcome}=createAgentChatQueueSettlement({
    pauseAgentChatConversationQueue:async()=>{throw new ReferenceError("pauseAgentChatConversationQueue is not defined")},
    ...bindings,
  } as unknown as AgentChatQueueSettlementPorts)
  return {reportRunOutcome}
}

async function fixture(){
  let active=A
  const registry=createStudioActiveRunRegistry()
  const chats=new Map([[A,createInitialStudioState({previewSession:null})],[B,createInitialStudioState({previewSession:null})]])
  const model={id:draft.modelId,modelChoice,providerStatus:"ready"}
  chats.get(A)!.chat.chatModelOptions=[model] as never
  chats.get(A)!.chat.queuedPrompts=[queued] as never
  chats.get(B)!.chat.agentPrompt="Unsent B stays here"
  const projections=new Map<string,unknown>()
  const notices:string[]=[]
  const starts:Array<{draft:unknown;context:unknown}>=[]
  let claimCount=0
  let refreshes=0
  const currentAuthority={get current(){return {...ticket,conversationKey:active}}}
  const strict=(candidate:typeof ticket)=>candidate.conversationKey===active&&candidate.modelAuthorityEpoch===ticket.modelAuthorityEpoch
  const dispatch=(key:string,action:unknown)=>chats.set(key,studioReducer(chats.get(key)!,action as never))
  const bindings={
    requiresCodevalancheNativePermissionSelection,
    input:{selectedWorkspace:{id:"workspace",rootDir:"C:/fixture"},composerDraftStorageSubject:{tenantId:"tenant",userId:"user"},conversation:{permissionMode:null},onConversationRunStateChange:()=>{}},
    chat:chats.get(A)!.chat,
    activeConversationKeyRef:{get current(){return active}},latestModelAuthoritySurfaceRef:currentAuthority,
    isModelAuthorityTicketCurrent:strict,isStudioConversationChatContinuationAuthorityCurrent,
    isRunModelAuthorityCurrent:createStudioRunAuthorityFence({
      workspaceId:"workspace",activeConversationKey:A,modelAuthorityIdentity:ticket.modelAuthorityIdentity,modelAuthorityEpoch:ticket.modelAuthorityEpoch,
      isActiveConversationChatStateCurrent:true,readBoundConversationKey:()=>active,readBoundModelAuthorityIdentity:()=>ticket.modelAuthorityIdentity,
      readBoundModelAuthorityEpoch:()=>ticket.modelAuthorityEpoch,readLatestModelAuthorityIdentity:()=>ticket.modelAuthorityIdentity,
      readCurrentAuthority:()=>currentAuthority.current,continuationControllers:new Map(),setError:()=>{},
    }).isRunModelAuthorityCurrent,
    captureCurrentModelAuthorityTicket:()=>({...ticket,conversationKey:active}),
    isAgentRunContextCurrent:()=>registry.isActive(A)||active===A,
    getActiveRunContext:()=>context,activeStudioRunRegistry:registry,getConversationChatState:(key:string)=>chats.get(key)!.chat,
    // Lot E — E1 (R2 S1b): the window holds no queue claim: an empty claim ledger.
    dispatchChatActionForConversation:dispatch,queueClaimLedgerRef:{current:createAgentChatQueueClaimLedger()},queueClaimLeasesRef:{current:new Map()},applyObservedQueueSnapshot:()=>"published",isQueueSnapshotCurrent:()=>true,
    reportAgentChatRunOutcome,getLatestObservedWorkspaceRevision:()=>"revision",
    createAgentChatQueueClaimLease:()=>({dispose(){},releaseIfUnbound:async()=>true}),
    claimAgentChatQueueHeadForRun:async()=>{claimCount++;return claimCount===1?{claimId:"claim-A2"}:null},
    resolveCodevalancheQueuedFastModeIntentForModel:()=>({kind:"not-requested"}),selectRunRouteForDraft:()=>({kind:"desktop-protocol"}),isAgentChatQueueDurablyClaimableRoute:()=>true,
    createRunPresentationScope:()=>({setError:(message:string)=>notices.push(message)}),resolveStudioSubmittedDraftActiveRunKind:()=>"native_full",formatStudioActiveRunConflictMessage:()=>"conflict",adoptActiveRunContext:()=>{},
    runCodevalancheDesktopAgentProtocolDraft:(nextDraft:unknown,nextContext:unknown)=>{starts.push({draft:nextDraft,context:nextContext});registry.register(context,{kind:"native_full",controller:new AbortController()})},
  }
  const queue=await loadQueueController(bindings)
  const runInput={
    authoritySignal:new AbortController().signal,isModelAuthorityCurrent:()=>strict(ticket),draft,runContext:context,workspaceRoot:"C:/fixture",workspaceName:"Fixture",activeRunKind:"native_full",activeStudioRunRegistry:registry,
    getConversationChatState:(key:string)=>chats.get(key)!.chat,dispatchChatActionForConversation:dispatch,
    clearSubmittedComposerDraft(){},clearSubmittedLocalChatAttachments(){},setError:(message:string)=>{if(message)notices.push(message)},setStudioFeedbackToast(){},setDesktopAgentProjection:(projection:unknown)=>projections.set(A,projection),onProjectionRestored:(projection:unknown)=>projections.set(A,projection),refreshDesktopAgentRunHistory(){},
    abortAgentRunIfContextStale:()=>false,throwIfAgentRunContextStale(){},isAgentRunContextCurrent:()=>registry.isActive(A)||active===A,isAbortError:(error:unknown)=>error instanceof DOMException&&error.name==="AbortError",
    handleStreamEvent:()=>null,checkpointLocalChatEntries(){},clearCheckpointLocalChatEntries(){},removeTransientLocalChatEntries:(key:string,entryIds:string[])=>dispatch(key,{type:"chat/removeLocalEntries",entryIds}),restoreSubmittedDraftToComposer(){},persistLocalChatEntriesAndReplaceRegeneratedTurn:async()=>true,
    routerRefresh:()=>{refreshes++},notifyRunCompleted:async()=>{notices.push("completed")},notifyRunFailed:async()=>{notices.push("failed")},writeDesktopAgentRunId(){},isCodexOrClaudeModel:()=>true,readCodevalancheDesktopRateLimitNotice:async()=>null,
    reportRunOutcome: (runContext: typeof context, completed: boolean, outcome?: AgentChatSendAdmissionReceipt) =>
      queue.reportRunOutcome(runContext, completed, undefined, { ...outcome, directTurn: true, turnId: draft.id }),
    startExternalRun:async(options:{onRunStarted:(id:string)=>Promise<void>;prompt:string;modelChoice:unknown;nativePermission:unknown})=>{
      assert.equal(options.prompt,draft.body);assert.deepEqual(options.modelChoice,modelChoice);assert.deepEqual(options.nativePermission,permission)
      await options.onRunStarted("run-A1")
      return {ok:true,runId:"run-A1",projection:buildCodevalancheAgentStudioProjection(eventsResponse("running") as never),finalText:"Partial before EOF"}
    },
  }
  return {registry,chats,projections,notices,starts,queue,runInput,setActive:(key:string)=>{active=key},getRefreshes:()=>refreshes,getClaims:()=>claimCount}
}

const flush=async()=>{for(let i=0;i<30;i++)await Promise.resolve()}

for (const queuedAcceptance of [false, true]) {
  test(`${queuedAcceptance ? "queued start" : "direct run cancellation"} preserves the newer composer in the real lifecycle and its stored draft`, async t => {
    const f = await fixture()
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
    const values = new Map<string, string>()
    Object.defineProperty(globalThis, "window", { configurable: true, value: {
      localStorage: { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) },
      dispatchEvent: () => true,
      // The cancel toast is translated, and the translator listens for the
      // language changing, as it does in the real window.
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    } })
    t.after(() => {
      f.registry.abortAll()
      if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
      else delete (globalThis as { window?: unknown }).window
    })
    const subject = { tenantId: "tenant", userId: "user" }
    let current = buildStudioChatComposerDraft({ ...draft, modelChoice: undefined } as never)
    let generation = 0
    const write = (body: string) => {
      current = { ...current, body }
      writeStoredComposerDraftState(subject, "workspace", "A", current)
      f.runInput.dispatchChatActionForConversation(A, { type: "chat/setPrompt", prompt: body })
    }
    write(queuedAcceptance ? "QA-DRAFT-20260913" : draft.body)
    const captured = generation
    let promptAtTransportStart = ""
    const input = { ...f.runInput,
      reportRunOutcome: () => {},
      clearSubmittedComposerDraft: () => {
        const cleared = clearAgentChatSubmittedComposerDraft({
          submittedBody: draft.body, currentBody: current.body, isContentCurrent: generation === captured,
          originatesFromQueueDrain: queuedAcceptance, runContext: context, activeConversationKey: A, renderedConversationId: "A",
          clearActiveInput: () => {}, patchActiveComposerDraft: patch => { generation += 1; write(patch.body) },
          patchStoredComposerDraft: () => {},
        })
        if (cleared) f.runInput.dispatchChatActionForConversation(A, { type: "chat/setComposerReferences", references: [] })
      },
      startExternalRun: async () => {
        promptAtTransportStart = f.chats.get(A)!.chat.agentPrompt
        generation += 1
        write("QA-DRAFT-20260913")
        throw new DOMException("Stopped", "AbortError")
      },
    }
    const running = runAgentChatDesktopProtocolLifecycle(input as never)
    if (queuedAcceptance) assert.equal(f.chats.get(A)!.chat.agentPrompt, "QA-DRAFT-20260913", "queued start must not clear the editor before transport")
    await running
    if (queuedAcceptance) assert.equal(promptAtTransportStart, "QA-DRAFT-20260913")
    assert.equal(f.chats.get(A)!.chat.agentPrompt, "QA-DRAFT-20260913")
    assert.equal(readStoredComposerDraftState(subject, "workspace", "A", "revision")?.body, "QA-DRAFT-20260913")
  })
}

test("EOF then switch to B retains A's Stop ownership and leaves queued A2 for the backend",async t=>{
  const f=await fixture()
  t.mock.timers.enable({apis:["setTimeout"]})
  const requests:string[]=[]
  let status:"approval"|"finished"="approval"
  const previousFetch=globalThis.fetch
  let publications = 0
  const publish = f.runInput.onProjectionRestored
  f.runInput.onProjectionRestored = projection => {
    publications++
    return publish(projection)
  }
  const reads: string[] = []
  const eventsPath = "/api/codevalanche-desktop/agent/runs/run-A1/events"
  globalThis.fetch = async (url, init) => {
    requests.push(String(url))
    reads.push([init?.method, init?.cache].join(" "))
    const reply = eventsResponse(status)
    if (status === "approval") reply.events.push({
      v: 1, runId: reply.runId, seq: 2, ts: "2026-09-07T10:00:01.000Z",
      kind: "approval.requested", payloadV: 1,
      payload: { approvalId: "approval_remote_execute", scope: "remote.execute", grant: "ask", boundary: "run" },
    })
    return new Response(JSON.stringify(reply), { status: 200 })
  }
  t.after(()=>{globalThis.fetch=previousFetch;f.registry.abortAll()})
  const running=runAgentChatDesktopProtocolLifecycle(f.runInput as never)
  await flush()
  f.setActive(B)
  assert.equal(f.registry.getServerRunId(A),"run-A1","EOF must retain the exact server run for Stop")
  assert.equal(f.chats.get(A)!.chat.isRunningAgent,true)
  assert.equal(f.getClaims(),0,"EOF must not start the queued second prompt")
  assert.equal(f.notices.includes("completed"),false)
  assert.equal(publications, 1, "the initial projection arrived before the tick")
  assert.deepEqual([...requests], [], "no read before the first follow tick")
  t.mock.timers.tick(AGENT_CHAT_DESKTOP_RUN_FOLLOW_INTERVAL_MS);await flush()
  assert.deepEqual(requests, [eventsPath])
  assert.deepEqual(reads, ["GET no-store"])
  assert.equal(publications, 2, "the first follow read published before checking its status")
  assert.equal((f.projections.get(A) as {status:string}).status,"waiting_remote_approval")
  const restored = f.projections.get(A)
  assert.ok(restored && typeof restored === "object" && "pendingRemoteApproval" in restored)
  assert.deepEqual(restored.pendingRemoteApproval, {
    approvalId: "approval_remote_execute", scope: "remote.execute",
    expectedRequestEventRef: "native-request:run-A1:2", expectedRequestRevision: 2,
  })
  assert.equal(f.registry.getServerRunId(A),"run-A1")
  assert.equal(f.chats.get(B)!.chat.agentPrompt,"Unsent B stays here")
  status="finished"
  t.mock.timers.tick(10_000);await flush();await running;await flush()
  assert.deepEqual(requests, [eventsPath, eventsPath])
  assert.deepEqual(reads, ["GET no-store", "GET no-store"])
  assert.equal((f.projections.get(A) as {assistantMessage:string}).assistantMessage,"Complete answer A.")
  assert.equal(f.notices.filter(message=>message==="completed").length,1)
  assert.ok(f.getRefreshes()>0)
  assert.equal(f.starts.length,0,"the renderer must not start the queued successor")
  assert.equal(f.getClaims(),0,"the renderer must not claim the queued successor")
  assert.deepEqual(f.chats.get(A)!.chat.queuedPrompts,[queued],"the backend-owned row stays projected for the user")
  assert.ok(requests.every(url=>url.includes("/runs/run-A1/events")),"following must only read events, never answer approvals or replay the turn")
})

test("an EOF restore needs a matching remote approval event even after the read settles", async () => {
  const { restoreCodevalancheAgentStudioRun } = await import("../lib/agent/codevalancheAgentStudioClient.ts")
  const id = "approval_remote_execute"
  async function restore(request?: { approvalId: string; scope: "remote.execute" | "fs.write" }) {
    const reply = eventsResponse("approval")
    assert.deepEqual(reply.state.pendingApprovalIds, [id])
    if (request) reply.events.push({
      v: 1, runId: reply.runId, seq: 2, ts: "2026-09-07T10:00:01.000Z",
      kind: "approval.requested", payloadV: 1,
      payload: { ...request, grant: "ask", boundary: "run" },
    })
    const reads: string[] = []
    const result = await restoreCodevalancheAgentStudioRun({
      runId: reply.runId,
      fetchImpl: async (url, init) => {
        reads.push([init?.method, url, init?.cache].join(" "))
        return new Response(JSON.stringify(reply), { status: 200 })
      },
    })
    assert.deepEqual(reads, ["GET /api/codevalanche-desktop/agent/runs/run-A1/events no-store"])
    assert.equal(result.ok, true)
    assert.equal(result.restoreState, "attached")
    assert.equal(result.projection.runId, "run-A1")
    return result.projection
  }

  const bare = await restore()
  assert.equal(bare.status, "running")
  assert.equal(bare.pendingRemoteApproval, null)
  assert.equal(bare.pendingApproval?.scope, "unsupported")
  assert.equal(bare.pendingApproval?.expectedRequestRevision, undefined)
  const other = await restore({ approvalId: "another", scope: "remote.execute" })
  assert.equal(other.status, "running")
  assert.equal(other.pendingRemoteApproval, null)
  const local = await restore({ approvalId: id, scope: "fs.write" })
  assert.equal(local.pendingRemoteApproval, null)
  assert.equal(local.pendingApproval?.scope, "fs.write")
  const remote = await restore({ approvalId: id, scope: "remote.execute" })
  assert.equal(remote.status, "waiting_remote_approval")
  assert.deepEqual(remote.pendingRemoteApproval, {
    approvalId: id, scope: "remote.execute",
    expectedRequestEventRef: "native-request:run-A1:2", expectedRequestRevision: 2,
  })
})

test("the viewer exposes no queued continuation entry point while B is selected",async()=>{
  const f=await fixture();f.setActive(B)
  assert.equal("runNextQueuedPrompt" in f.queue,false)
  assert.equal(f.starts.length,0)
  assert.equal(f.getClaims(),0)
  assert.deepEqual(f.chats.get(A)!.chat.queuedPrompts,[queued])
  f.registry.abortAll()
})

test("a followed failure is reported once and never starts the queued successor",async t=>{
  const f=await fixture();t.mock.timers.enable({apis:["setTimeout"]})
  const previousFetch=globalThis.fetch
  globalThis.fetch=(async()=>new Response(JSON.stringify(eventsResponse("failed")),{status:200})) as typeof fetch
  t.after(()=>{globalThis.fetch=previousFetch;f.registry.abortAll()})
  const pending=runAgentChatDesktopProtocolLifecycle(f.runInput as never);await flush();f.setActive(B)
  t.mock.timers.tick(AGENT_CHAT_DESKTOP_RUN_FOLLOW_INTERVAL_MS);await flush();await pending
  assert.equal(f.notices.filter(message=>message==="completed").length,0)
  assert.equal(f.notices.filter(message=>message==="failed").length,1)
  assert.equal(f.registry.isActive(A),false)
  assert.equal(f.starts.length,0)
  assert.equal(f.getClaims(),0)
})

test("Stop releases an EOF follower promptly without waiting for another poll or replaying the queued turn",async t=>{
  const f=await fixture();t.mock.timers.enable({apis:["setTimeout"]})
  const pending=runAgentChatDesktopProtocolLifecycle(f.runInput as never);await flush();f.setActive(B)
  assert.equal(f.registry.abort(A),true)
  await flush();await pending
  assert.equal(f.registry.isActive(A),false)
  assert.equal(f.starts.length,0)
  assert.equal(f.notices.includes("completed"),false)
})

test("background authority never admits a queued turn after account, workspace or model-settings changes",()=>{
  for(const patch of [{workspaceId:"another"},{modelAuthorityIdentity:"other-account"},{modelAuthorityEpoch:"account:workspace:2"}]){
    assert.equal(isStudioConversationChatContinuationAuthorityCurrent({ticket,currentAuthority:{...ticket,conversationKey:B,...patch}}),false)
  }
  assert.equal(isStudioConversationChatContinuationAuthorityCurrent({ticket,currentAuthority:{...ticket,conversationKey:B}}),true)
})

// ---------------------------------------------------------------------------
// H96: RE-ENTERING A CONVERSATION WHOSE RUN IS WAITING FOR THE USER
//
// Measured on the installed 0.2.7776 (2026-09-22, the reference profile): a run
// requested a `terminal.exec` approval while its conversation's viewer was
// closed. A local approval leaves the projection at status `running` with a
// `pendingApproval`, and a run waiting for a person then emits nothing at all.
// 55 minutes later the conversation was re-entered -- from the sidebar and from
// the Running panel's Open, neither of which carries a run id in the URL -- and
// the re-entry effect reached its elapsed-time staleness branch, judged the
// LIVE run stale, dropped the projection and ERASED the stored run id. The
// transcript showed the prompt and nothing after it: no Stop, no running
// indicator, no approval card, and no way to answer the approval from the
// conversation ever again.
//
// These tests drive the container's real re-entry effect and the chat panel's
// real card gate, so the staleness branch is exercised exactly as it ships.
// ---------------------------------------------------------------------------

const H96_RUN_ID = "run_fb5a6b4f864a"
const H96_APPROVAL_ID = "native_codex_run_fb5a6b4f864a_0"

function h96Projection(input: { minutesAgo: number; approval: boolean; status?: string }) {
  const latestAt = new Date(Date.now() - input.minutesAgo * 60_000).toISOString()
  const startedAt = new Date(Date.now() - (input.minutesAgo + 2) * 60_000).toISOString()
  const state = {
    ...createEmptyCodevalancheAgentRunState(),
    runId: H96_RUN_ID,
    status: input.status || "running",
    pendingApprovalIds: input.approval ? [H96_APPROVAL_ID] : [],
  }
  const events = [
    { v: 1, runId: H96_RUN_ID, seq: 1, ts: startedAt, kind: "run.started", payloadV: 1, payload: {} },
    input.approval
      ? {
        v: 1, runId: H96_RUN_ID, seq: 251, ts: latestAt, kind: "approval.requested", payloadV: 1,
        payload: {
          approvalId: H96_APPROVAL_ID, scope: "terminal.exec", grant: "ask", boundary: "provider",
          nativeRequest: { title: "Run command", commandPreview: "powershell -NoProfile -Command Get-ChildItem" },
        },
      }
      : { v: 1, runId: H96_RUN_ID, seq: 9, ts: latestAt, kind: "tool.stdout", payloadV: 1, payload: {} },
  ]
  return buildCodevalancheAgentStudioProjection({ runId: H96_RUN_ID, state, events } as never)
}

/** Run the shipped container's conversation re-entry effect once. */
function h96RunReentryEffect(scope: Record<string, unknown>) {
  const file = "app/studio/_components/containers/useAgentChatRunObservation.ts"
  const tree = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let effect: ts.Node | undefined
  let openingRead: ts.VariableStatement | undefined
  const visit = (node: ts.Node) => {
    if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
      && node.expression.expression.getText(tree) === "useEffect"
      && node.getText(tree).includes("readDesktopAgentRunIdFromUrl()")) effect = node
    if (ts.isVariableStatement(node)
      && node.declarationList.declarations.some(declaration => declaration.name.getText(tree) === "beginOpeningRead")) openingRead = node
    ts.forEachChild(node, visit)
  }
  visit(tree)
  assert.ok(effect, "the conversation re-entry effect must still be findable")
  assert.ok(openingRead, "the re-entry fixture must use the production opening session")
  const code = ts.transpileModule(`${openingRead.getText(tree)}\n${effect.getText(tree)}`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  new Function(...Object.keys(scope), code)(...Object.values(scope))
}

/** The chat panel's own gate for the card strip that carries the approval. */
function h96TrustGate(projection: unknown) {
  const file = "app/studio/_components/CodevalancheStudioChatPanel.tsx"
  const tree = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let statement: ts.Node | undefined
  const visit = (node: ts.Node) => {
    if (ts.isVariableStatement(node) && node.getText(tree).includes("const hasDesktopAgentTrustGate")) statement = node
    ts.forEachChild(node, visit)
  }
  visit(tree)
  assert.ok(statement, "the chat panel's approval-card gate must still be findable")
  const code = ts.transpileModule(`${statement.getText(tree)}; module.exports = hasDesktopAgentTrustGate`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  const holder = { exports: false as unknown }
  new Function("input", "module", code)(
    { desktopAgentProjection: projection, desktopAgentRevertState: null }, holder,
  )
  return holder.exports
}

async function h96Reenter(t: { after: (fn: () => void) => void }, options: {
  projection: unknown
  urlRunId?: string | null
  /** Audit CT-07: what the restore answers for a run paused on a subscription quota. */
  quotaCheckpoint?: { status: string; resetAt: string | null } | null
}) {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  const values = new Map<string, string>()
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
    // The sidebar row and the Running panel's Open both land on /studio with
    // workspaceId + conversationId only -- neither carries a run id, so neither
    // can take the URL shortcut past the staleness branch.
    location: { search: options.urlRunId ? `?desktopRunId=${encodeURIComponent(options.urlRunId)}` : "" },
    dispatchEvent: () => true,
  } })
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete (globalThis as { window?: unknown }).window
  })
  const workspace = { id: "workspace", rootDir: "C:/fixture" }
  writeStoredDesktopAgentRunId(workspace.id, "A", workspace.rootDir, H96_RUN_ID, ticket.modelAuthorityIdentity)
  const restores: string[] = []
  const cleanups: unknown[] = []
  let projection: unknown = "untouched"
  const openRestoresSettled: string[] = []
  h96RunReentryEffect({
    // H102 (lane I2): the effect now also tells the interrupted-run hydration
    // that this open's own restore has answered. Nothing below asserts on it.
    buildAgentChatDesktopRunOpenRestoreKey,
    setDesktopRunOpenRestoreSettledKey: (key: string) => { openRestoresSettled.push(key) },
    useEffect: (fn: () => unknown) => { cleanups.push(fn()) },
    captureModelAuthorityTicket: () => ticket,
    isModelAuthorityTicketCurrent: () => true,
    refreshDesktopAgentRunHistory: () => {},
    resolveCodevalancheDesktopStudioWorkspaceRoot,
    input: { selectedWorkspace: workspace, conversationId: "A" },
    modelAuthorityIdentity: ticket.modelAuthorityIdentity,
    modelAuthorityEpoch: ticket.modelAuthorityEpoch,
    activeConversationKey: A,
    activeConversationKeyRef: { current: A },
    observationScopeKey: buildAgentChatDesktopRunOpenRestoreKey(A, ticket.modelAuthorityEpoch),
    openingRunRef: { current: null },
    setOpeningRunKey: () => {},
    resolveLedger: createCodevalancheAgentStudioRunEventLedger,
    readDesktopAgentProjection: () => typeof projection === "object" ? projection : null,
    readCodevalancheAgentStudioLifecycleStatus,
    isAgentChatRunHydrationTerminalStatus,
    activeStudioRunRegistry: createStudioActiveRunRegistry(),
    desktopRunIdUrlAuthorityRef: { current: null },
    readDesktopAgentRunIdFromUrl,
    readStoredDesktopAgentRunId,
    writeStoredDesktopAgentRunId,
    clearStoredDesktopAgentRunId,
    shouldRestoreCodevalancheDesktopAgentProjection,
    isCodevalancheAgentStudioRestoreDefinitive: () => true,
    setDesktopAgentProjection: (next: unknown) => { projection = next },
    restoreCodevalancheAgentStudioRun: async ({ runId, expectedScope }: { runId: string; expectedScope: unknown }) => {
      assert.deepEqual(expectedScope, { workspaceId: workspace.id, conversationId: "A" })
      restores.push(runId)
      return options.quotaCheckpoint
        ? { ok: false, projection: options.projection, restoreState: "attached", quotaCheckpoint: options.quotaCheckpoint, error: "subscription_quota_exhausted" }
        : { ok: true, projection: options.projection, restoreState: "attached" }
    },
  })
  await flush()
  for (const cleanup of cleanups) if (typeof cleanup === "function") cleanup()
  return {
    restores,
    projection,
    storedRunId: () => readStoredDesktopAgentRunId(workspace.id, "A", workspace.rootDir, ticket.modelAuthorityIdentity),
  }
}

for (const entry of ["the sidebar", "the Running panel's Open"] as const) {
  test(`re-entry via ${entry} rebinds a run that has waited on an approval far past the staleness window`, async t => {
    const waiting = h96Projection({ minutesAgo: 55, approval: true })
    assert.equal((waiting as { status: string }).status, "running", "a local approval leaves the run at status running")
    const result = await h96Reenter(t, { projection: waiting })

    assert.deepEqual(result.restores, [H96_RUN_ID], "re-entry must read the run the breadcrumb names")
    assert.notEqual(result.projection, null, "a live run must not be dropped for being quiet while it waits for a person")
    assert.equal(result.storedRunId(), H96_RUN_ID, "the breadcrumb back to the run must survive re-entry")

    const projection = result.projection as {
      pendingApproval: { approvalId: string; scope: string; commandPreview: string | null } | null
    }
    const activity = resolveAgentChatRunActivity({
      optimisticLocal: false, inFlightRequest: false, desktopProjection: projection as never,
    })
    assert.equal(activity.isRunning, true, "the composer must come back showing Stop, not Send")
    assert.equal(activity.source, "desktop_projection", "and it must be the durable run that says so")
    assert.equal(projection.pendingApproval?.approvalId, H96_APPROVAL_ID, "the card must name the run's own approval")
    assert.equal(projection.pendingApproval?.scope, "terminal.exec")
    assert.ok(projection.pendingApproval?.commandPreview, "the card must show the command it would unblock")
    assert.equal(h96TrustGate(projection), true, "the chat panel's card strip must render for the restored approval")
  })
}

// 053db617e (15 Oct 2026) retired the clock rule: a restored projection is
// authoritative, and silence cannot revoke a run's observation/Stop identity,
// so a quiet run that waits for nobody is kept too (pinned by
// codevalanche-watched-run-restoration-settlement.test.mjs).
test("a run that is merely quiet, with nothing waiting on the user, is kept on re-entry", async t => {
  const quiet = await h96Reenter(t, { projection: h96Projection({ minutesAgo: 55, approval: false }) })
  assert.notEqual(quiet.projection, null, "silence alone must not drop a run the server still reports")
  assert.equal(quiet.storedRunId(), H96_RUN_ID, "and the breadcrumb back to it survives")
  const fresh = await h96Reenter(t, { projection: h96Projection({ minutesAgo: 1, approval: false }) })
  assert.notEqual(fresh.projection, null, "a run that spoke a minute ago is still live")
  assert.equal(fresh.storedRunId(), H96_RUN_ID)
})

test("the restored approval is answered once against the run's own id, and an answered card cannot answer again", async t => {
  const entered = await h96Reenter(t, { projection: h96Projection({ minutesAgo: 55, approval: true }) })
  type AnswerProjection = Parameters<typeof sendCodevalancheAgentApprovalAnswer>[0]["projection"]
  const restored = entered.projection as AnswerProjection
  const posts: Array<{ url: string; method: string | undefined; approvalId: string; scope: string; eventRef: string; revision: number }> = []
  const fetchImpl: typeof fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body))
    posts.push({ url: String(url), method: init?.method, approvalId: body.approvalId, scope: body.scope,
      eventRef: body.expectedRequestEventRef, revision: body.expectedRequestRevision })
    return Response.json({
      ok: true, requestId: "fixture-approve", runId: H96_RUN_ID,
      state: { runId: H96_RUN_ID, status: "running" },
    })
  }

  // The container answers with the projection's own ids and refuses to send
  // anything when the projection holds no approval -- which is precisely the
  // state an answered approval leaves behind.
  const answer = async (current: AnswerProjection) => {
    const approval = current.pendingApproval
    if (!current.runId || !approval) return
    return sendCodevalancheAgentApprovalAnswer({ projection: current, approvalId: approval.approvalId,
      scope: approval.scope, choice: "once", fetchImpl })
  }

  assert.deepEqual(await answer(restored), { ok: true, runId: H96_RUN_ID, nextRunId: null })
  assert.equal(posts.length, 1, "one answer is one request")
  assert.equal(posts[0]?.approvalId, H96_APPROVAL_ID, "the answer must reach the approval the run is actually holding")
  assert.ok(posts[0]?.url.includes(`/runs/${H96_RUN_ID}/approve`), "and it must reach that run")
  assert.equal(posts[0]?.method, "POST")
  assert.equal(posts[0]?.scope, "terminal.exec")
  assert.equal(posts[0]?.eventRef, `native-request:${H96_RUN_ID}:251`)
  assert.equal(posts[0]?.revision, 251)

  const answered = h96Projection({ minutesAgo: 55, approval: false })
  assert.equal(answered.pendingApproval, null, "an answered approval leaves no card behind")
  await answer(answered)
  assert.equal(posts.length, 1, "a second answer has nothing to answer and is never sent")
})

test("the queued follow-up stays paused while the restored run waits, and the renderer never claims it", async t => {
  const f = await fixture()
  t.after(() => f.registry.abortAll())
  const waiting = await h96Reenter(t, { projection: h96Projection({ minutesAgo: 55, approval: true }) })

  assert.equal(resolveAgentChatRunActivity({
    optimisticLocal: false, inFlightRequest: false, desktopProjection: waiting.projection as never,
  }).isRunning, true, "the restored run holds the conversation, so the queue cannot drain")
  assert.deepEqual(f.chats.get(A)!.chat.queuedPrompts, [queued], "the backend-owned row stays projected for the user")
  assert.equal(f.getClaims(), 0, "nothing in the renderer may claim the follow-up while the run is still waiting")
  assert.equal(f.starts.length, 0)

  // The run settles -- approved and finished, or stopped from the Running
  // panel. Only then is the conversation free for the backend tick to claim the
  // head, and claiming it exactly once is the durable authority's own contract
  // (see codevalanche-queue-permission-claim.test.mts).
  const settled = h96Projection({ minutesAgo: 0, approval: false, status: "finished" })
  assert.equal(resolveAgentChatRunActivity({
    optimisticLocal: false, inFlightRequest: false, desktopProjection: settled as never,
  }).isRunning, false)
  assert.equal(f.getClaims(), 0, "the renderer still never claims the successor")
  assert.equal(f.starts.length, 0, "and never starts it")
  assert.deepEqual(f.chats.get(A)!.chat.queuedPrompts, [queued])
})

// Audit CT-07 (26 Sep 2026): a run paused on a subscription quota keeps status
// `running` and journals nothing until the reset, often for hours. The clock
// judged it stale on re-entry: the projection AND the breadcrumb were dropped,
// so the run vanished (no Stop, no "paused until") and its answer came later.
test("a run paused on a subscription quota is never judged stale by the clock on re-entry", async t => {
  const resetAt = new Date(Date.now() + 3 * 60 * 60_000).toISOString()
  const paused = await h96Reenter(t, {
    projection: h96Projection({ minutesAgo: 55, approval: false }),
    quotaCheckpoint: { status: "paused_quota", resetAt },
  })
  assert.notEqual(paused.projection, null, "a run waiting for its quota reset stays on screen")
  assert.equal(paused.storedRunId(), H96_RUN_ID, "and the breadcrumb back to it survives")
  const done = await h96Reenter(t, {
    projection: h96Projection({ minutesAgo: 55, approval: false }),
    quotaCheckpoint: { status: "completed", resetAt: null },
  })
  // 053db617e: there is no clock rule left to apply, so a finished checkpoint
  // keeps the restored run as any other authoritative restore does.
  assert.notEqual(done.projection, null, "a finished checkpoint is not a reason to drop the restored run")
  assert.equal(done.storedRunId(), H96_RUN_ID)
})
