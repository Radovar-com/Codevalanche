import assert from "node:assert/strict"
import test from "node:test"
import { runAgentChatDesktopProtocolLifecycle } from "../app/studio/_components/containers/agentChatDesktopProtocolRunLifecycle.ts"
import type { CodevalancheAgentStudioProjection } from "../lib/agent/codevalancheAgentStudioProjection.ts"
import { applyAgentChatDesktopProtocolStreamEvent, createAgentChatHarnessTelemetry } from "../app/studio/_components/containers/agentChatRunEventHandlers.ts"
import { createInitialStudioState, studioReducer } from "../app/studio/_state/studioReducer.ts"
import type { CodevalancheAgentEvent } from "../lib/agent/codevalancheAgentPlatformKernel.ts"
import { restoreCodevalancheAgentStudioRun } from "../lib/agent/codevalancheAgentStudioClient.ts"
import { projectCodevalancheStudioConversationReadModel } from "../app/studio/_components/containers/codevalancheStudioConversationProjection.ts"
import { followCadenceWithoutWaiting } from "./_helpers/codevalancheFollowCadence.mts"

const RUN_ID="run_transport_1"
const RUN_STARTED_AT="2026-09-05T10:00:00.000Z"
function projection(input: {
  status: CodevalancheAgentStudioProjection["status"]
  assistantMessage?: string | null
  pendingApproval?: boolean
}): CodevalancheAgentStudioProjection {
  return {
    runId: RUN_ID,
    runtimeTruth: {},
    status: input.status,
    summary: input.status,
    assistantMessage: input.assistantMessage ?? null,
    pendingRemoteApproval: null,
    pendingApproval: input.pendingApproval
      ? ({ approvalId: "approval_1", scope: "terminal.exec" } as unknown as CodevalancheAgentStudioProjection["pendingApproval"])
      : null,
    externalDiff: null,
    externalDiffDecision: null,
    changeSet: null,
    externalDiffVerified: false,
    proofCard: { runId: RUN_ID, status: "unverified", claims: [] } as unknown as CodevalancheAgentStudioProjection["proofCard"],
    timeline: [
      { id: `${RUN_ID}:1:run.started:0`, seq: 1, ts: RUN_STARTED_AT, kind: "run.started", label: "Run started", detail: null, tone: "neutral" },
    ] as unknown as CodevalancheAgentStudioProjection["timeline"],
    messageParts: [],
    childActivities: [],
  } as unknown as CodevalancheAgentStudioProjection
}

function buildFinishedRunEventsResponse() {
  return {
    requestId: "req_events",
    ok: true,
    runId: RUN_ID,
    state: {
      runId: RUN_ID,
      status: "finished",
      pendingApprovalIds: [],
      // The shape a native-harness turn really has: the answer lives on the
      // resolved external_agent.run tool call, which is where the projection
      // reads `assistantMessage` from. This is the D42 run's own shape.
      toolCalls: [
        {
          toolCallId: "external_1",
          capabilityId: "external_agent.run",
          status: "resolved",
          input: {},
          output: { assistantMessage: "Merged the arena." },
        },
      ],
      evidence: [],
      approvals: [],
      externalDiffDecisions: [],
      planProposals: [],
      // Required by the projection's proof card: a state without it makes
      // `restoreCodevalancheAgentStudioRun` THROW, which the follow swallows as
      // a transport hiccup and then spins on forever. See the receipt's Risks.
      claimWaivers: [],
      permissionSnapshot: [],
      effectivePermissions: [],
      degradedEvents: [],
      cancelRequested: false,
      failedReason: null,
      finishedAt: "2026-09-05T10:03:00.000Z",
      pendingUserQuestion: null,
      recovery: null,
    },
    events: [
      { v: 1, runId: RUN_ID, seq: 1, ts: RUN_STARTED_AT, kind: "run.started", payloadV: 1, payload: {} },
      {
        v: 1, runId: RUN_ID, seq: 2, ts: "2026-09-05T10:03:00.000Z", kind: "run.finished",
        payloadV: 1, payload: { assistantMessage: "Merged the arena." },
      },
    ],
  }
}

function buildLiveAnswerLifecycleInput(recorder: {
  refreshes: number
  completions: number
  addedEntries: Array<Array<{ id: string }>>
  droppedEntryIds: string[][]
  contextCurrent: boolean
  /** REPAIR 5: every `chat/setRunningStartedAt` the lifecycle dispatches. */
  runClockAnchors?: number[]
  /** REPAIR 5: the anchor the stub's heartbeat carried, for an exact compare. */
  heartbeatStartedAtMs?: number
}) {
  return {
    draft: {
      id: "draft_live_1",
      conversationId: "conversation_1",
      body: "fix the tetris",
      createdAt: RUN_STARTED_AT,
      workspaceRevision: "rev-1",
      attachments: [],
      modelId: "local:gemma-4",
      reasoningEffort: null,
      mode: "chat" as const,
    },
    runContext: {
      workspaceId: "workspace_1",
      conversationId: "conversation_1",
      conversationKey: "workspace_1:conversation_1",
      projectContext: null,
    },
    conversationEntries: [],
    activeGoal: null,
    authoritySignal: new AbortController().signal,
    isModelAuthorityCurrent: () => true,
    workspaceRoot: "C:/projects/demo",
    workspaceName: "demo",
    fetchRunSettings: async () => ({ profile: {}, permissions: {} }),
    composePromptWithProfile: (prompt: string) => prompt,
    buildPermissionSnapshotForRun: () => [],
    activeRunKind: "desktop-agent",
    activeStudioRunRegistry: {
      hasBlocking: () => false,
      register: () => true,
      release: () => undefined,
      unregister: () => undefined,
      setServerRunId: () => undefined,
    },
    activeConversationKeyRef: { current: "workspace_1:conversation_1" },
    getConversationChatState: () => ({ localEntries: [], queuedPrompts: [], runningElapsedMs: 0 }),
    dispatchChatActionForConversation: (
      _key: string,
      action: { type: string; entries?: Array<{ id: string }>; startedAtMs?: number },
    ) => {
      if (action.type === "chat/addLocalEntries" && action.entries) recorder.addedEntries.push(action.entries)
      // REPAIR 5. The middle of the server clock's path. Without this the
      // lifecycle's own heartbeat handler could be deleted -- the route would
      // still write a frame and the reducer would still accept a number -- and
      // every test in this suite stayed green (adversarial pass 2, mutation E).
      if (action.type === "chat/setRunningStartedAt" && typeof action.startedAtMs === "number") {
        recorder.runClockAnchors?.push(action.startedAtMs)
      }
    },
    patchActiveComposerDraft: () => undefined,
    patchStoredComposerDraft: () => undefined,
    clearSubmittedComposerDraft: () => undefined,
    setError: () => undefined,
    setStudioFeedbackToast: () => undefined,
    abortAgentRunIfContextStale: () => false,
    throwIfAgentRunContextStale: () => undefined,
    // Flipped to false by the test once the assertions are in, so the follow
    // reports "stale" and stops instead of holding a timer for its full bound.
    isAgentRunContextCurrent: () => recorder.contextCurrent,
    isAbortError: () => false,
    removeTransientLocalChatEntries: (_key: string, ids: string[]) => { recorder.droppedEntryIds.push(ids) },
    clearSubmittedLocalChatAttachments: () => undefined,
    restoreSubmittedDraftToComposer: () => undefined,
    persistLocalChatEntriesAndReplaceRegeneratedTurn: async () => true,
    checkpointLocalChatEntries: () => undefined,
    clearCheckpointLocalChatEntries: () => undefined,
    routerRefresh: () => { recorder.refreshes += 1 },
    notifyRunCompleted: async () => { recorder.completions += 1 },
    notifyRunFailed: async () => undefined,
    reportRunOutcome: () => undefined,
    refreshDesktopAgentRunHistory: () => undefined,
    setDesktopAgentProjection: () => undefined,
    writeDesktopAgentRunId: () => undefined,
    canAutoApproveRemoteApproval: () => false,
    isCodexOrClaudeModel: () => false,
    buildProviderOptionsForRun: async () => ({}),
    handleStreamEvent: () => null,
    readAssistantDeltaFromEvent: () => null,
    createLocalEntryBodyFlush: () => ({ push: () => undefined, flush: () => undefined, cancel: () => undefined }),
    // The turn answered -- and the run is STILL RUNNING on the server.
    //
    // The stub hands the lifecycle a liveness frame through `options.onHeartbeat`
    // before it resolves, which is exactly what `codevalancheAgentStudioClient`
    // does with a heartbeat off the stream. That puts the lifecycle's own
    // heartbeat handler on the tested path instead of only its two ends.
    startExternalRun: async (options: {
      onHeartbeat?: (heartbeat: {
        runId: string
        ts: string
        startedAt: string | null
        elapsedMs: number | null
        headSeq: number | null
      }) => void
    }) => {
      // Anchored to the real clock, not to RUN_STARTED_AT: the resolver drops a
      // server start that is in the future, so a fixed timestamp would make the
      // assertion depend on the wall clock of the machine running the suite.
      const startedAtMs = Date.now() - 47_000
      recorder.heartbeatStartedAtMs = startedAtMs
      options.onHeartbeat?.({
        runId: RUN_ID,
        ts: new Date().toISOString(),
        startedAt: new Date(startedAtMs).toISOString(),
        elapsedMs: 47_000,
        headSeq: 2,
      })
      return {
        ok: true,
        runId: RUN_ID,
        finalText: "I'll read the relevant parts...",
        projection: projection({ status: "running", assistantMessage: "I'll read the relevant parts..." }),
      }
    },
  } as unknown as Parameters<typeof runAgentChatDesktopProtocolLifecycle>[0]
}


test("a question at stream end is published once and replay keeps a single card and alert", async t => {
  followCadenceWithoutWaiting(t)
  const recorder = { refreshes: 0, completions: 0, addedEntries: [] as Array<Array<{ id: string }>>,
    droppedEntryIds: [] as string[][], contextCurrent: true }
  const input = buildLiveAnswerLifecycleInput(recorder)
  const initial = {
    ...projection({ status: "waiting_user_input" }),
    pendingUserQuestion: { requestId: "question-1", requestedAt: RUN_STARTED_AT, questions: [{ prompt: "Which file?" }] },
  } as CodevalancheAgentStudioProjection
  const alerts: string[] = []
  const checkpoints: string[] = []
  const published: string[] = []
  input.notifyRunNeedsInput = ({ requestId }) => alerts.push(requestId)
  input.checkpointLocalChatEntries = entries => checkpoints.push(...entries.map(entry => entry.id))
  input.setDesktopAgentProjection = value => { if (value) published.push(value.status) }
  let polls = 0
  input.startExternalRun = async () => ({
    ok: true, runId: RUN_ID, projection: initial,
    restoreSend: async () => ({
      ok: true, runId: RUN_ID, restoreState: "attached",
      projection: ++polls === 1 ? { ...initial } : projection({ status: "finished", assistantMessage: "Done." }),
    }),
  })
  await runAgentChatDesktopProtocolLifecycle(input)
  assert.deepEqual(alerts, ["question-1"])
  const questionId = "desktop-assistant-draft_live_1:question:question-1"
  assert.deepEqual(checkpoints.filter(id => id === questionId), [questionId])
  assert.equal(recorder.addedEntries.flat().filter(entry => entry.id === questionId).length, 1)
  assert.ok(recorder.droppedEntryIds.flat().includes(questionId))
  assert.deepEqual(published, ["waiting_user_input", "waiting_user_input", "finished"])
})

test("resumed live projection answer reaches chat before terminal state",async(t)=>{
 followCadenceWithoutWaiting(t);
 const recorder={refreshes:0,completions:0,addedEntries:[] as Array<Array<{id:string}>>,droppedEntryIds:[] as string[][],contextCurrent:true};
 const actions: unknown[]=[]; const projections:CodevalancheAgentStudioProjection[]=[]; const urls:string[]=[];
 const input=buildLiveAnswerLifecycleInput(recorder);
 input.startExternalRun=async()=>({ok:true,runId:RUN_ID,projection:projection({status:"waiting_user_input",assistantMessage:"Which file should I edit?"})});
 input.dispatchChatActionForConversation=(_key,action)=>{actions.push(action)};
 input.onProjectionRestored=(restored)=>{if(restored.status === "running"){projections.push(restored);recorder.contextCurrent=false}};
 const savedFetch=globalThis.fetch;
 globalThis.fetch=(async(url:unknown)=>{
  urls.push(String(url));
  const response=buildFinishedRunEventsResponse();
  response.state.status="running";response.state.toolCalls[0]!.output.assistantMessage="Resumed answer is already available";
  response.events=response.events.slice(0,1);
  return {ok:true,status:200,json:async()=>response} as Response;
 }) as typeof fetch;
 try {
  await runAgentChatDesktopProtocolLifecycle(input);
  assert.ok(urls.some(url=>url.includes('/events')),"the real restore client must have polled durable events");
  assert.equal(projections.length,1);
  assert.equal(projections[0]!.status,"running");
  assert.equal(projections[0]!.assistantMessage,"Resumed answer is already available");
  assert.equal(recorder.completions,0,"the fixture never publishes a terminal state");
  assert.ok(JSON.stringify(actions).includes("Resumed answer is already available"),"Real lifecycle received the running answer projection but dispatched no answer update to chat");
 } finally {recorder.contextCurrent=false;globalThis.fetch=savedFetch}
})

function deltaEvent(seq: number, text: string, itemId: string, runId = RUN_ID): CodevalancheAgentEvent {
  return { v:1,runId,seq,ts:RUN_STARTED_AT,kind:"tool.stdout",payloadV:1,
    payload:{chunk:JSON.stringify({format:"codevalanche.assistant_delta.v1",text,itemId,done:false})},
  } as CodevalancheAgentEvent
}

test("restore does not hand events to the live owner when the projection belongs to another run",async()=>{
  const response=buildFinishedRunEventsResponse()
  response.state.runId="other-run"
  response.events=[deltaEvent(2,"must not publish","resumed")] as any
  const batches:unknown[]=[]
  await restoreCodevalancheAgentStudioRun({runId:RUN_ID,onEvents:events=>batches.push(events),
    fetchImpl:async()=>({ok:true,status:200,json:async()=>response}) as Response,
  })
  assert.deepEqual(batches,[])
})

test("resumed durable deltas reach the background owning row once, then terminal adoption removes duplicates",async(t)=>{
  followCadenceWithoutWaiting(t)
  const recorder={refreshes:0,completions:0,addedEntries:[] as Array<Array<{id:string}>>,droppedEntryIds:[] as string[][],contextCurrent:true}
  const owner="workspace_1:conversation_1", background="workspace_1:conversation_other"
  const states=new Map([[owner,createInitialStudioState({previewSession:null})],[background,createInitialStudioState({previewSession:null})]])
  const input=buildLiveAnswerLifecycleInput(recorder)
  let modelViewCurrent=true, polls=0, liveBody=""
  const seen:number[]=[]
  input.isModelAuthorityCurrent=()=>modelViewCurrent
  input.dispatchChatActionForConversation=(key,action)=>{states.set(key,studioReducer(states.get(key)!,action))}
  input.getConversationChatState=key=>states.get(key)!.chat
  input.removeTransientLocalChatEntries=(key,entryIds)=>{
    recorder.droppedEntryIds.push(entryIds)
    input.dispatchChatActionForConversation(key,{type:"chat/removeLocalEntries",entryIds})
  }
  const telemetry=createAgentChatHarnessTelemetry()
  input.handleStreamEvent=(conversationKey,assistantEntryId,event)=>{
    seen.push(event.seq)
    return applyAgentChatDesktopProtocolStreamEvent({conversationKey,assistantEntryId,event,telemetry,
      getConversationChatState:input.getConversationChatState,dispatchChatActionForConversation:input.dispatchChatActionForConversation})
  }
  const before=deltaEvent(2,"Before.","initial"), resumed=deltaEvent(3,"After.","resumed")
  input.startExternalRun=async options=>{
    options.onEventCursor?.(2);options.onEvent(before)
    modelViewCurrent=false // another conversation/model is displayed; this run still owns its original row
    return {ok:true,runId:RUN_ID,projection:{...projection({status:"waiting_user_input"}),pendingUserQuestion:{
      requestId:"question-1",requestedAt:RUN_STARTED_AT,questions:[{prompt:"Which file should I edit?"}],
    }} as any}
  }
  input.onProjectionRestored=restored=>{
    if(restored.status==="running") liveBody=states.get(owner)!.chat.localEntries.find(entry=>entry.id==="desktop-assistant-draft_live_1")?.body || ""
  }
  const savedFetch=globalThis.fetch
  globalThis.fetch=(async()=>{
    polls++
    const response=buildFinishedRunEventsResponse()
    response.state.status=polls<=2?"running":"finished"
    response.state.toolCalls[0]!.output.assistantMessage=polls<=2?"":"Before.\n\nAfter."
    // An answer that carries another run's event is refused whole, and the next poll is read as usual.
    response.events=[response.events[0]!,before,resumed,...(polls===1?[deltaEvent(99,"foreign","foreign","other-run")]:[])] as any
    return {ok:true,status:200,json:async()=>response} as Response
  }) as typeof fetch
  try {
    await runAgentChatDesktopProtocolLifecycle(input)
    assert.equal(liveBody,"Before.\n\nAfter.","real handler/reducer must show resumed text while running")
    assert.equal(polls,3,"the refused answer is read again")
    assert.deepEqual(seen,[2,3],"previous stream events, repeated poll events, and foreign runs must not replay")
    assert.equal(recorder.completions,1)
    assert.equal(recorder.refreshes,1)
    assert.equal(states.get(background)!.chat.localEntries.length,0)
    assert.equal(states.get(owner)!.chat.localEntries.some(entry=>entry.id==="desktop-assistant-draft_live_1"),false)
    assert.equal(states.get(owner)!.chat.localEntries.some(entry=>entry.id.includes(":question:")),false,"answered question card is adopted away with the terminal turn")
    // Lot fidelity F-C: the clear-before-persist race. The server writes
    // `run.finished`, then the turn's transcript; the one read at the end can
    // land in between. The answered turn therefore stays as it was read, bound
    // to the run, until the server's copy is on the page.
    const localEntries=states.get(owner)!.chat.localEntries
    const kept=localEntries.find(entry=>entry.id===`desktop-kept-assistant-${RUN_ID}`)
    assert.equal(kept?.body,"Before.\n\nAfter.","the answer as it was read stays on screen")
    assert.equal(kept?.runId,RUN_ID,"bound to its run, so the server's copy takes its place")
    assert.equal(kept?.status,"done")
    assert.equal(localEntries.find(entry=>entry.role==="user")?.runId,RUN_ID,"the prompt stays too, bound to the run")
    const serverEntry=(id:string,kind:"user"|"agent",body:string)=>({id,kind,title:kind==="user"?"Prompt":"Answer",body,
      createdAt:RUN_STARTED_AT,relatedId:RUN_ID,status:"neutral" as const,changedPaths:[],changedFiles:[],changedFileDiffs:[],coordinationFileDiffs:[]})
    const prompt=serverEntry(`message:desktop-run-user:${RUN_ID}`,"user","fix the tetris")
    // The read landed before the server wrote the turn: the page holds only the admitted prompt.
    const early=projectCodevalancheStudioConversationReadModel({serverEntries:[prompt],localEntries})
    assert.deepEqual(early.turns.map(turn=>[turn.role,turn.body]),[["user","fix the tetris"],["assistant","Before.\n\nAfter."]],
      "the prompt is never left without the answer the person read")
    // A later read brings the server's copy: it alone is shown, once.
    const written=projectCodevalancheStudioConversationReadModel({serverEntries:[prompt,serverEntry(`message:desktop-run-assistant:${RUN_ID}`,"agent","Before.\n\nAfter.")],localEntries})
    assert.deepEqual(written.turns.map(turn=>[turn.role,turn.source]),[["user","server"],["assistant","server"]])
  } finally {recorder.contextCurrent=false;globalThis.fetch=savedFetch}
})

test("durable deltas replace an earlier projection-only preview without duplicating it",async(t)=>{
  followCadenceWithoutWaiting(t)
  const recorder={refreshes:0,completions:0,addedEntries:[] as Array<Array<{id:string}>>,droppedEntryIds:[] as string[][],contextCurrent:true}
  const input=buildLiveAnswerLifecycleInput(recorder)
  let state=createInitialStudioState({previewSession:null}), polls=0, finalLiveBody=""
  input.dispatchChatActionForConversation=(_key,action)=>{state=studioReducer(state,action)}
  input.getConversationChatState=()=>state.chat
  const telemetry=createAgentChatHarnessTelemetry()
  input.handleStreamEvent=(conversationKey,assistantEntryId,event)=>applyAgentChatDesktopProtocolStreamEvent({
    conversationKey,assistantEntryId,event,telemetry,getConversationChatState:input.getConversationChatState,
    dispatchChatActionForConversation:input.dispatchChatActionForConversation,
  })
  input.startExternalRun=async()=>({ok:true,runId:RUN_ID,projection:projection({status:"waiting_user_input"})})
  input.onProjectionRestored=restored=>{
    if(restored.status==="running" && polls===2){
      finalLiveBody=state.chat.localEntries.find(entry=>entry.id==="desktop-assistant-draft_live_1")?.body || ""
      recorder.contextCurrent=false
    }
  }
  const savedFetch=globalThis.fetch
  globalThis.fetch=(async()=>{
    polls++
    const response=buildFinishedRunEventsResponse()
    response.state.status="running"
    response.state.toolCalls[0]!.output.assistantMessage="Preview"
    response.events=polls===1?response.events.slice(0,1):[deltaEvent(2,"Preview", "resumed"),deltaEvent(3," continued", "resumed")] as any
    return {ok:true,status:200,json:async()=>response} as Response
  }) as typeof fetch
  try {
    await runAgentChatDesktopProtocolLifecycle(input)
    assert.equal(finalLiveBody,"Preview continued")
    assert.equal(recorder.completions,0)
  } finally {recorder.contextCurrent=false;globalThis.fetch=savedFetch}
})

test("a stale conversation or stopped owner cannot receive deltas from an in-flight restore",async(t)=>{
  followCadenceWithoutWaiting(t)
  for(const ending of ["stale","stopped"] as const){
    const recorder={refreshes:0,completions:0,addedEntries:[] as Array<Array<{id:string}>>,droppedEntryIds:[] as string[][],contextCurrent:true}
    const input=buildLiveAnswerLifecycleInput(recorder)
    const seen:number[]=[]
    let controller:AbortController|undefined
    input.activeStudioRunRegistry.register = (_context, registered) => {
      assert.ok(registered.controller, "the followed run must register its Stop controller")
      controller = registered.controller
      return true
    }
    input.startExternalRun=async()=>({ok:true,runId:RUN_ID,projection:projection({status:"waiting_user_input"})})
    input.handleStreamEvent=(_key,_entry,event)=>{seen.push(event.seq);return null}
    const savedFetch=globalThis.fetch
    globalThis.fetch=(async()=>{
      if(ending==="stale")recorder.contextCurrent=false
      else controller!.abort()
      const response=buildFinishedRunEventsResponse()
      response.events=[deltaEvent(2,"must not publish","resumed")] as any
      return {ok:true,status:200,json:async()=>response} as Response
    }) as typeof fetch
    try {
      await runAgentChatDesktopProtocolLifecycle(input)
      if (ending === "stopped") assert.equal(controller?.signal.aborted, true)
      assert.deepEqual(seen,[],ending)
      assert.equal(recorder.completions,0,ending)
      assert.equal(recorder.refreshes,0,ending)
    } finally {recorder.contextCurrent=false;globalThis.fetch=savedFetch}
  }
})


