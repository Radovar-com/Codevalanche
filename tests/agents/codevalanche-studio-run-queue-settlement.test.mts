/**
 * THE QUEUE CLAIM A RUN OF THIS WINDOW HOLDS, AND ITS SETTLEMENT (R2 step S1, lot E · E1).
 *
 * A characterization matrix of the three functions R2's first step moves out of
 * AgentChatContainer.tsx: `reportRunOutcome` (a run's end), `markQueuedClaimStarted`
 * (a claimed queued message starts) and `restoreClaimedQueueRun` (a window takes
 * over a queued run the server started, from a queue snapshot).
 *
 * It was written BEFORE the move and passed on the container's own code
 * (`loadSettlement` cut the three functions out of the container's source); after
 * the move the same scenarios run against the module. Every port the functions
 * reach is a recorder: each test states the order and the arguments of those calls
 * and the claim state left behind. Nothing here reaches a network.
 */
import assert from "node:assert/strict"
import test from "node:test"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS } from "../../lib/client-runtime/codevalancheRouteRequest.ts"
import { createEmptyCodevalancheChatKernelState } from "../../lib/agent/codevalancheAgentRunStateHelpers.ts"

import { CODEVALANCHE_STUDIO_QUEUE_RUN_DID_NOT_FINISH_NOTICE } from "../../app/studio/_components/codevalancheStudioComposerFollowUpNoticeModel.ts"
import {
  projectQueueSnapshotToRunPrompts,
  type AgentChatQueueHeadClaim,
  type QueueAuthoritySnapshot,
  type QueueServerRunKind,
} from "../../app/studio/_components/containers/agentChatQueueAuthorityClient.ts"
import {
  createAgentChatQueueClaimLedger,
  createAgentChatQueueSettlement,
  type AgentChatQueueSettlementPorts,
} from "../../app/studio/_components/containers/agentChatQueueSettlement.ts"
import { reportAgentChatRunOutcome } from "../../app/studio/_components/containers/agentChatRunReceipts.ts"
import { readStoredDesktopAgentRunId } from "../../app/studio/_components/containers/codevalancheDesktopAgentRunStorage.ts"
import type { StudioConversationChatAuthorityTicket } from "../../app/studio/_components/containers/useStudioConversationChatStates.ts"
import type { AgentChatRunSettlementOptions } from "../../app/studio/_components/containers/agentChatRunReceipts.ts"
import type { StudioAgentRunContext } from "../../app/studio/_components/containers/useStudioRunController.ts"
import type { StudioChatRunPromptDraft as StudioChatPromptDraft } from "../../app/studio/_components/containers/studioComposerRunDraftStorage.ts"
import { createCodevalancheStudioMessage } from "../../lib/localization/codevalancheStudioLocalization.ts"

const WORKSPACE_ROOT = "C:/fixture/ws"
const KEY = "ws:conv"
const OTHER_KEY = "ws:other"
const RUN_CONTEXT: StudioAgentRunContext = {
  workspaceId: "ws", conversationId: "conv", conversationKey: KEY, selectedPath: null, projectContext: null,
}
const CLAIM: AgentChatQueueHeadClaim = {
  rowId: "pqr_head", claimantId: "pqc_window_a", claimId: "pqc_claim_head", snapshotSha256: "a".repeat(64),
}
const QUEUED_RUN = "cwad_queued_run"
const TICKET: StudioConversationChatAuthorityTicket = {
  workspaceId: "ws", conversationKey: KEY, modelAuthorityIdentity: "identity-a", modelAuthorityEpoch: "identity-a:0",
}
const AT = "2026-09-25T10:00:00.000Z"
const RETIRED_AGENT_LOOP_MESSAGE_KEY =
  "studio.core.thisQueuedRunBelongsToCodevalancheSRetiredAgentLoopAndCannotBeResumedYourPromptRemainsAvailableToSubmitWithTheSelectedNativeHarness"

// ── Queue snapshots ─────────────────────────────────────────────────────────

function payload(id: string): StudioChatPromptDraft {
  return { id, conversationId: "conv", body: id, createdAt: AT, attachments: [], modelId: "codex:gpt-5.6", reasoningEffort: null, mode: "write" }
}

function row(id: string) {
  return {
    rowId: `pqr_${id}`, revision: 1, snapshotSha256: `sha_${id}`, actor: "local-user",
    createdAt: AT, updatedAt: AT, idempotencyKey: `enqueue:${id}`, payload: payload(id),
  }
}

type StartedClaimInput = { claim?: AgentChatQueueHeadClaim; serverRunId?: string; serverRunKind?: QueueServerRunKind; startedAt?: string | null }

function startedClaim(input: StartedClaimInput = {}): QueueAuthoritySnapshot["claims"][number] {
  const claim = input.claim ?? CLAIM
  return {
    rowId: claim.rowId, revision: 2, snapshotSha256: claim.snapshotSha256, actor: "local-user",
    createdAt: AT, updatedAt: AT, idempotencyKey: `claim:${claim.claimId}`, payload: payload("cq_head"),
    delivery: {
      state: "claimed", claimId: claim.claimId, claimantId: claim.claimantId,
      startedAt: input.startedAt === undefined ? AT : input.startedAt,
      serverRunId: input.serverRunId ?? QUEUED_RUN,
      serverRunKind: input.serverRunKind ?? "desktop_agent",
    },
  }
}

function snapshot(input: { rows?: string[]; paused?: boolean; claims?: QueueAuthoritySnapshot["claims"] } = {}): QueueAuthoritySnapshot {
  return {
    workspaceId: "ws", conversationId: "conv", queueGeneration: "pqg_1", sequence: 7,
    dispatchPaused: input.paused ?? false,
    rows: (input.rows ?? []).map(row),
    claims: input.claims ?? [],
    migration: null,
    capabilities: { liveInterjection: false },
  }
}

// ── The claim state the functions share ─────────────────────────────────────
// Step S1b put the claim, its run, its run kind and its start receipt (four maps
// until then) into one ledger record per conversation; only this adapter changed.

type HeldClaim = {
  claim: AgentChatQueueHeadClaim
  serverRunId?: string
  serverRunKind?: QueueServerRunKind
  observingRun?: boolean
  /** The start receipt remembered for the claim. */
  start?: Promise<boolean>
}

function createClaimState() {
  const queueClaimLedgerRef = { current: createAgentChatQueueClaimLedger() }
  return {
    ports: { queueClaimLedgerRef },
    hold(key: string, held: HeldClaim) {
      queueClaimLedgerRef.current.hold(key, {
        claim: held.claim,
        ...(held.serverRunId !== undefined ? { serverRunId: held.serverRunId } : {}),
        ...(held.serverRunKind !== undefined ? { serverRunKind: held.serverRunKind } : {}),
        ...(held.observingRun ? { observingRun: true } : {}),
      })
      if (held.start !== undefined) queueClaimLedgerRef.current.startSettlements.set(key, held.start)
    },
    read(key: string) {
      const record = queueClaimLedgerRef.current.get(key)
      return {
        claim: record?.claim ?? null,
        serverRunId: record?.serverRunId ?? null,
        serverRunKind: record?.serverRunKind ?? null,
        start: queueClaimLedgerRef.current.startSettlements.get(key) ?? null,
        observedRunId: record?.observingRun ? record.serverRunId ?? null : null,
      }
    },
  }
}

// ── The harness ─────────────────────────────────────────────────────────────

type Call = readonly unknown[]

type Settlement = {
  restoreClaimedQueueRun: (snapshot: QueueAuthoritySnapshot, conversationKey: string, ticket: StudioConversationChatAuthorityTicket) => void
  markQueuedClaimStarted: (runContext: StudioAgentRunContext, serverRunId: string, serverRunKind: QueueServerRunKind) => Promise<boolean>
  reportRunOutcome: (
    runContext: StudioAgentRunContext,
    completed: boolean,
    settledAs?: "failed" | "cancelled",
    options?: AgentChatRunSettlementOptions,
  ) => Promise<boolean>
}

type SettleRequest = {
  workspaceId: string
  conversationId: string
  claim: AgentChatQueueHeadClaim
  action: string
  serverRunId?: string
  serverRunKind?: QueueServerRunKind
  applySnapshot: (snapshot: QueueAuthoritySnapshot) => void
}

type RestoreResult = { ok: boolean; quotaCheckpoint?: unknown; projection: { runId: string; status: string } }

type HarnessOptions = {
  onTurnSettled?: (key: string, id: string, success: boolean) => void
  onUnwatchedRunEnded?: (runId: string) => void
  /** The conversation on screen; the run's own by default. */
  activeConversationKey?: string
  /** Whether this window's run registry has a live run for the conversation. */
  inFlight?: boolean
  rootDir?: string
  continuationRefused?: boolean
  /** The settlement's answer, and the snapshot it hands back. */
  settle?: (request: SettleRequest) => boolean | Promise<boolean>
  settleSnapshot?: QueueAuthoritySnapshot
  /** The pause's answer: a snapshot, or a throw. */
  pause?: () => QueueAuthoritySnapshot
  /** The window's read of a run. */
  restore?: (runId: string) => Promise<RestoreResult>
  useRestoreClient?: boolean
}

/**
 * The three functions under test, from the module, with the same ports the
 * container gives them. (Before the move — lot E, E1, S1 matrix commit — this cut
 * the three functions out of AgentChatContainer.tsx instead; the scenarios did not
 * change.)
 */
function loadSettlement(ports: AgentChatQueueSettlementPorts): Settlement {
  return createAgentChatQueueSettlement(ports)
}

function summarize(action: { type: string; prompts?: readonly StudioChatPromptDraft[]; isRunning?: boolean }) {
  if (action.type === "chat/setQueuedPrompts") {
    return { type: action.type, prompts: (action.prompts ?? []).map((prompt) => [prompt.id, prompt.queueDelivery?.state ?? null]) }
  }
  if (action.type === "chat/setRunning") return { type: action.type, isRunning: action.isRunning }
  return { type: action.type }
}

function createHarness(options: HarnessOptions = {}) {
  const log: Call[] = []
  const state = createClaimState()
  const activeConversationKeyRef = { current: options.activeConversationKey ?? KEY }
  const queuedPromptsRef = { current: [] as StudioChatPromptDraft[] }
  let ticketCurrent = true
  const continuations = new Set<AbortController>()
  const ports: AgentChatQueueSettlementPorts = {
    ...state.ports,
    onTurnSettled: options.onTurnSettled,
    onUnwatchedRunEnded: options.onUnwatchedRunEnded,
    input: {
      selectedWorkspace: { rootDir: options.rootDir ?? WORKSPACE_ROOT },
      setError: (message: unknown) => { log.push(["setError", message]) },
      onConversationRunStateChange: (conversationId: string, runState: string) => { log.push(["runState", conversationId, runState]) },
    },
    activeConversationKeyRef,
    activeStudioRunRegistry: { isActive: (_key: string) => options.inFlight ?? false },
    beginModelAuthorityContinuation: () => {
      if (options.continuationRefused) return null
      const controller = new AbortController()
      continuations.add(controller)
      return { controller, finish: () => { continuations.delete(controller); log.push(["finish"]) } }
    },
    isModelAuthorityTicketCurrent: (_ticket: StudioConversationChatAuthorityTicket) => ticketCurrent,
    getActiveRunContext: () => RUN_CONTEXT,
    createRunPresentationScope: (runContext: StudioAgentRunContext) => ({
      setError: (message: unknown) => { log.push(["presentationError", runContext.conversationKey, message]) },
    }),
    dispatchChatActionForConversation: (conversationKey: string, action: { type: string }) => {
      log.push(["dispatch", conversationKey, summarize(action)])
    },
    setDesktopAgentProjectionForConversation: (conversationKey: string, projection: { status: string } | null) => {
      log.push(["projection", conversationKey, projection?.status ?? null])
    },
    setStudioFeedbackToast: (toast: { kind: string; message: string }) => { log.push(["toast", toast.kind, toast.message]) },
    applyObservedQueueSnapshot: (snapshot) => {
      const prompts = projectQueueSnapshotToRunPrompts(snapshot)
      queuedPromptsRef.current = prompts
      log.push(["dispatch", activeConversationKeyRef.current, summarize({ type: "chat/setQueuedPrompts", prompts })])
      return "published"
    },
    isQueueSnapshotCurrent: () => ticketCurrent,
    // The network, stood in.
    settleAgentChatQueueHeadClaim: async (request: SettleRequest) => {
      log.push(["settle", request.action, {
        workspaceId: request.workspaceId,
        conversationId: request.conversationId,
        claimId: request.claim.claimId,
        ...("serverRunId" in request ? { serverRunId: request.serverRunId } : {}),
        ...("serverRunKind" in request ? { serverRunKind: request.serverRunKind } : {}),
      }])
      if (options.settleSnapshot) request.applySnapshot(options.settleSnapshot)
      return options.settle ? options.settle(request) : true
    },
    pauseAgentChatConversationQueue: async (scope: { workspaceId: string; conversationId: string }) => {
      log.push(["pause", scope.workspaceId, scope.conversationId])
      if (!options.pause) throw new Error("this test does not expect a pause")
      return options.pause()
    },
    // A read answers with only the fields these functions look at.
    restoreCodevalancheAgentStudioRun: options.useRestoreClient ? undefined : (async ({ runId }: { runId: string }) => {
      log.push(["restore", runId])
      if (!options.restore) throw new Error("this test does not expect a read of the run")
      return options.restore(runId)
    }) as unknown as AgentChatQueueSettlementPorts["restoreCodevalancheAgentStudioRun"],
    reportAgentChatRunOutcome,
  }
  const settlement = loadSettlement(ports)
  return {
    log,
    state,
    settlement,
    queuedPromptsRef,
    setTicketCurrent: (current: boolean) => { ticketCurrent = current },
    retireAuthority: () => { ticketCurrent = false; for (const controller of continuations) controller.abort() },
    names: () => log.map((call) => call[0]),
  }
}

test("annotation outcomes identify direct and queued drafts and ignore handoffs", async () => {
  const events: unknown[] = []
  const harness = createHarness({ restore: readRun("finished"), onTurnSettled: (...args) => events.push(args) })
  await harness.settlement.reportRunOutcome(RUN_CONTEXT, true, undefined, { directTurn: true, turnId: "direct" })
  await harness.settlement.reportRunOutcome(RUN_CONTEXT, false, undefined, { directTurn: true, turnId: "later", startHandedToQueue: true })
  await harness.settlement.reportRunOutcome(RUN_CONTEXT, false, "cancelled", { directTurn: true, turnId: "stop", admittedRunId: "r1" })
  harness.settlement.restoreClaimedQueueRun(snapshot({ claims: [startedClaim()] }), KEY, TICKET)
  await waitForFinish(harness)
  assert.deepEqual(events, [[KEY, "direct", true], [KEY, "stop", false], [KEY, "cq_head", true]])
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => { resolve = settle })
  return { promise, resolve }
}

async function flush() {
  for (let index = 0; index < 20; index += 1) await new Promise((resolve) => setImmediate(resolve))
}

async function waitForFinish(harness: ReturnType<typeof createHarness>, count = 1) {
  const deadline = Date.now() + 5_000
  while (harness.names().filter(name => name === "finish").length < count) {
    if (Date.now() > deadline) throw new Error("the continuation never finished")
    await new Promise((resolve) => setImmediate(resolve))
  }
  await flush()
}

const acknowledged = () => Promise.resolve(true)
const outcomeCalls = (completed: boolean): Call[] => [
  ["dispatch", KEY, { type: "chat/setRunning", isRunning: false }],
  ["runState", "conv", completed ? "completed" : "idle"],
]

// ── reportRunOutcome: a run's end ───────────────────────────────────────────

test("reportRunOutcome: a completed queued run whose start was acknowledged completes its own claim, forgets it, and reports the run completed", async () => {
  const harness = createHarness({ settleSnapshot: snapshot({ rows: ["cq_next"] }) })
  harness.state.hold(KEY, { claim: CLAIM, serverRunId: QUEUED_RUN, serverRunKind: "desktop_agent", observingRun: true, start: acknowledged() })
  assert.equal(await harness.settlement.reportRunOutcome(RUN_CONTEXT, true), true)
  assert.deepEqual(harness.log, [
    ["settle", "complete_claim", { workspaceId: "ws", conversationId: "conv", claimId: CLAIM.claimId, serverRunId: QUEUED_RUN }],
    ["dispatch", KEY, { type: "chat/setQueuedPrompts", prompts: [["cq_next", "queued"]] }],
    ...outcomeCalls(true),
  ])
  assert.deepEqual(harness.queuedPromptsRef.current.map((prompt) => prompt.id), ["cq_next"], "the conversation on screen shows the answer")
  assert.deepEqual(harness.state.read(KEY), {
    claim: null, serverRunId: null, serverRunKind: null, start: null, observedRunId: null,
  })
})

test("reportRunOutcome: a completed run without a start receipt settles nothing and keeps the claim for a later snapshot", async () => {
  const cases: Array<[string, HeldClaim]> = [
    ["no receipt", { claim: CLAIM, serverRunId: QUEUED_RUN, serverRunKind: "desktop_agent" }],
    ["a refused receipt", { claim: CLAIM, serverRunId: QUEUED_RUN, serverRunKind: "desktop_agent", start: Promise.resolve(false) }],
    ["no run bound", { claim: CLAIM, start: acknowledged() }],
  ]
  for (const [what, held] of cases) {
    const harness = createHarness()
    harness.state.hold(KEY, { ...held, observingRun: Boolean(held.serverRunId) })
    assert.equal(await harness.settlement.reportRunOutcome(RUN_CONTEXT, true), false, what)
    assert.deepEqual(harness.log, [], `${what}: no settlement is asked for, and the run is not reported over`)
    const after = harness.state.read(KEY)
    assert.equal(after.claim, CLAIM, what)
    assert.equal(after.serverRunId, held.serverRunId ?? null, what)
    assert.equal(after.observedRunId, null, `${what}: a later snapshot may take the run over again`)
  }
})

test("reportRunOutcome: a completed queued run waits for its pending start receipt before completing its claim", async () => {
  const receipt = deferred<boolean>()
  const harness = createHarness()
  harness.state.hold(KEY, { claim: CLAIM, serverRunId: QUEUED_RUN, serverRunKind: "desktop_agent", start: receipt.promise })
  const reported = harness.settlement.reportRunOutcome(RUN_CONTEXT, true)
  await flush()
  assert.deepEqual(harness.names(), [], "nothing is settled before the start is acknowledged")
  receipt.resolve(true)
  assert.equal(await reported, true)
  assert.deepEqual(harness.names(), ["settle", "dispatch", "runState"])
  assert.equal(harness.log[0]?.[1], "complete_claim")
})

test("reportRunOutcome: a failed queued run releases its claim; the rest stays paused and one sentence says Retry sends it", async () => {
  const harness = createHarness({ settleSnapshot: snapshot({ rows: ["cq_test_it", "cq_ship_it"], paused: true }) })
  harness.state.hold(KEY, { claim: CLAIM, serverRunId: QUEUED_RUN, serverRunKind: "desktop_agent", start: acknowledged() })
  assert.equal(await harness.settlement.reportRunOutcome(RUN_CONTEXT, false, "failed"), true)
  assert.deepEqual(harness.log, [
    ["settle", "release_claim", { workspaceId: "ws", conversationId: "conv", claimId: CLAIM.claimId, serverRunId: QUEUED_RUN }],
    ["dispatch", KEY, { type: "chat/setQueuedPrompts", prompts: [["cq_test_it", "paused"], ["cq_ship_it", "paused"]] }],
    ["toast", "error", CODEVALANCHE_STUDIO_QUEUE_RUN_DID_NOT_FINISH_NOTICE],
    ...outcomeCalls(false),
  ])
  assert.equal(harness.state.read(KEY).claim, null)
})

test("reportRunOutcome: a stopped queued run releases its claim without a sentence, and a failed last one says nothing", async () => {
  const stopped = createHarness({ settleSnapshot: snapshot({ rows: ["cq_test_it"], paused: true }) })
  stopped.state.hold(KEY, { claim: CLAIM, serverRunId: QUEUED_RUN, serverRunKind: "desktop_agent", start: acknowledged() })
  assert.equal(await stopped.settlement.reportRunOutcome(RUN_CONTEXT, false, "cancelled"), true)
  assert.deepEqual(stopped.names(), ["settle", "dispatch", "dispatch", "runState"], "released, no sentence: the person pressed Stop")

  const last = createHarness({ settleSnapshot: snapshot({ rows: [] }) })
  last.state.hold(KEY, { claim: CLAIM, serverRunId: QUEUED_RUN, serverRunKind: "desktop_agent", start: acknowledged() })
  assert.equal(await last.settlement.reportRunOutcome(RUN_CONTEXT, false, "failed"), true)
  assert.equal(last.names().includes("toast"), false, "nothing is left to hold, so nothing is said")
})

test("reportRunOutcome: a release waits for a pending start receipt, and sends no run id when none is bound", async () => {
  const receipt = deferred<boolean>()
  const harness = createHarness()
  harness.state.hold(KEY, { claim: CLAIM, start: receipt.promise })
  const reported = harness.settlement.reportRunOutcome(RUN_CONTEXT, false)
  await flush()
  assert.deepEqual(harness.names(), [], "the release waits for the start receipt")
  receipt.resolve(false)
  assert.equal(await reported, true)
  assert.deepEqual(harness.log[0], ["settle", "release_claim", { workspaceId: "ws", conversationId: "conv", claimId: CLAIM.claimId }])
})

test("reportRunOutcome: a refused settlement keeps the claim for a later snapshot to retry, and the run is not reported over", async () => {
  for (const completed of [true, false]) {
    const harness = createHarness({ settle: () => false })
    harness.state.hold(KEY, { claim: CLAIM, serverRunId: QUEUED_RUN, serverRunKind: "desktop_agent", observingRun: true, start: acknowledged() })
    assert.equal(await harness.settlement.reportRunOutcome(RUN_CONTEXT, completed, completed ? undefined : "failed"), false)
    assert.deepEqual(harness.names(), ["settle"], "no rows, no sentence, no end reported")
    const after = harness.state.read(KEY)
    assert.equal(after.claim, CLAIM)
    assert.equal(after.serverRunId, QUEUED_RUN)
    assert.equal(after.serverRunKind, "desktop_agent")
    assert.notEqual(after.start, null)
    assert.equal(after.observedRunId, null)
  }
})

test("reportRunOutcome: a settlement for a conversation not on screen updates that conversation's rows, not the screen's, and says nothing", async () => {
  const harness = createHarness({ activeConversationKey: OTHER_KEY, settleSnapshot: snapshot({ rows: ["cq_test_it"], paused: true }) })
  harness.state.hold(KEY, { claim: CLAIM, serverRunId: QUEUED_RUN, serverRunKind: "desktop_agent", start: acknowledged() })
  assert.equal(await harness.settlement.reportRunOutcome(RUN_CONTEXT, false, "failed"), true)
  assert.deepEqual(harness.log, [
    ["settle", "release_claim", { workspaceId: "ws", conversationId: "conv", claimId: CLAIM.claimId, serverRunId: QUEUED_RUN }],
    ["dispatch", KEY, { type: "chat/setQueuedPrompts", prompts: [["cq_test_it", "paused"]] }],
    ...outcomeCalls(false),
  ])
  assert.deepEqual(harness.queuedPromptsRef.current, [], "the screen's rows are another conversation's")
})

test("reportRunOutcome: a direct run the server never admitted pauses the rows behind it, and its conversation shows them paused", async () => {
  const harness = createHarness({ pause: () => snapshot({ rows: ["cq_next"], paused: true }) })
  assert.equal(await harness.settlement.reportRunOutcome(RUN_CONTEXT, false), true)
  assert.deepEqual(harness.log, [
    ["pause", "ws", "conv"],
    ["dispatch", KEY, { type: "chat/setQueuedPrompts", prompts: [["cq_next", "paused"]] }],
    ...outcomeCalls(false),
  ])
  assert.deepEqual(harness.queuedPromptsRef.current.map((prompt) => prompt.id), ["cq_next"], "the same observed projection shows the pause")
})

test("reportRunOutcome: a pause that fails is said on the run's own screen, and the run is not reported over", async () => {
  const failing = createHarness({ pause: () => { throw new Error("queue_pause_failed:snapshot_unavailable") } })
  assert.equal(await failing.settlement.reportRunOutcome(RUN_CONTEXT, false), false)
  // #155 (a): the sentence Stop says for the same refusal, never the code (the header showed it raw).
  const sentence = createCodevalancheStudioMessage("studio.runRefusal.queuePauseFailed")
  assert.deepEqual(failing.log, [
    ["pause", "ws", "conv"],
    ["presentationError", KEY, sentence],
  ])

  const odd = createHarness({ pause: () => { throw "not an Error" } })
  assert.equal(await odd.settlement.reportRunOutcome(RUN_CONTEXT, false), false)
  assert.deepEqual(odd.log[1], ["presentationError", KEY, sentence])
})

test("reportRunOutcome: the exact native admission leaves the failure to the motor without a second pause", async () => {
  const harness = createHarness()
  assert.equal(await harness.settlement.reportRunOutcome(RUN_CONTEXT, false, "failed", { directTurn: true, admittedRunId: "run_direct" }), true)
  assert.deepEqual(harness.log, outcomeCalls(false))
})

test("reportRunOutcome: a completed direct run pauses nothing", async () => {
  const harness = createHarness()
  assert.equal(await harness.settlement.reportRunOutcome(RUN_CONTEXT, true), true)
  assert.deepEqual(harness.log, outcomeCalls(true))
})

test("reportRunOutcome: while a claim is held the window never pauses the queue itself, even after a direct run it never saw admitted", async () => {
  const harness = createHarness()
  harness.state.hold(KEY, { claim: CLAIM, serverRunId: QUEUED_RUN, serverRunKind: "desktop_agent", start: acknowledged() })
  assert.equal(await harness.settlement.reportRunOutcome(RUN_CONTEXT, false), true)
  assert.deepEqual(harness.names(), ["settle", "dispatch", "runState"], "released through the authority, never paused here")
})

test("reportRunOutcome: the end of a direct turn leaves a held queue claim alone and reports its own end (B9 part 2)", async () => {
  const admitted = createHarness()
  admitted.state.hold(KEY, { claim: CLAIM, serverRunId: QUEUED_RUN, serverRunKind: "desktop_agent", observingRun: true, start: acknowledged() })
  assert.equal(await admitted.settlement.reportRunOutcome(RUN_CONTEXT, false, undefined, { directTurn: true, admittedRunId: "run_direct" }), true)
  assert.deepEqual(admitted.log, outcomeCalls(false), "no settlement, no pause: the composer returns to Send")
  const after = admitted.state.read(KEY)
  assert.equal(after.claim, CLAIM, "the queued run's claim stays with the server's settlement")
  assert.equal(after.observedRunId, QUEUED_RUN)

  const neverAdmitted = createHarness({ pause: () => snapshot({ rows: ["cq_next"], paused: true }) })
  neverAdmitted.state.hold(KEY, { claim: CLAIM, serverRunId: QUEUED_RUN, serverRunKind: "desktop_agent", start: acknowledged() })
  assert.equal(await neverAdmitted.settlement.reportRunOutcome(RUN_CONTEXT, false, undefined, { directTurn: true }), true)
  assert.deepEqual(neverAdmitted.names(), ["pause", "dispatch", "dispatch", "runState"], "a turn the server never admitted pauses the rows behind it, as any such turn does")
})

test("reportRunOutcome: a direct send refused because the conversation was busy, and handed to its queue, pauses nothing (Sol 24 Nov 2026)", async () => {
  // Measured on Maintainer's profile, 24 Nov 2026: three times the start answered queue_claim_active
  // while the Coordinator ran its own turn; the words were enqueued and paused 0.3 s later, so the
  // row stood grey "Paused" and never ran. Nothing ran and nothing failed: no pause.
  const handed = createHarness()
  assert.equal(await handed.settlement.reportRunOutcome(RUN_CONTEXT, false, undefined, { directTurn: true, startHandedToQueue: true }), true)
  assert.deepEqual(handed.log, outcomeCalls(false), "no pause: the queued words run when the busy turn ends")
})

// ── markQueuedClaimStarted: a claimed queued message starts ─────────────────

test("markQueuedClaimStarted: with no claim held there is nothing to mark", async () => {
  const harness = createHarness()
  assert.equal(await harness.settlement.markQueuedClaimStarted(RUN_CONTEXT, QUEUED_RUN, "desktop_agent"), false)
  assert.deepEqual(harness.log, [])
  assert.equal(harness.state.read(KEY).serverRunId, null)
})

test("markQueuedClaimStarted: a blank run id marks nothing", async () => {
  const harness = createHarness()
  harness.state.hold(KEY, { claim: CLAIM })
  assert.equal(await harness.settlement.markQueuedClaimStarted(RUN_CONTEXT, "   ", "desktop_agent"), false)
  assert.deepEqual(harness.log, [])
  assert.deepEqual([harness.state.read(KEY).serverRunId, harness.state.read(KEY).serverRunKind], [null, null])
})

test("markQueuedClaimStarted: a claim already bound to another run or another kind is not rebound", async () => {
  const otherRun = createHarness()
  otherRun.state.hold(KEY, { claim: CLAIM, serverRunId: "cwad_other_run", serverRunKind: "desktop_agent" })
  assert.equal(await otherRun.settlement.markQueuedClaimStarted(RUN_CONTEXT, QUEUED_RUN, "desktop_agent"), false)
  assert.deepEqual(otherRun.log, [])
  assert.equal(otherRun.state.read(KEY).serverRunId, "cwad_other_run")

  const otherKind = createHarness()
  otherKind.state.hold(KEY, { claim: CLAIM, serverRunKind: "agent_loop" })
  assert.equal(await otherKind.settlement.markQueuedClaimStarted(RUN_CONTEXT, QUEUED_RUN, "desktop_agent"), false)
  assert.deepEqual(otherKind.log, [])
  assert.equal(otherKind.state.read(KEY).serverRunKind, "agent_loop")
  assert.equal(otherKind.state.read(KEY).serverRunId, null)
})

test("markQueuedClaimStarted: the first start binds the trimmed run id and kind, and asks start_claim once with them", async () => {
  const started = snapshot({ claims: [startedClaim()] })
  const harness = createHarness({ activeConversationKey: OTHER_KEY, settleSnapshot: started })
  harness.state.hold(KEY, { claim: CLAIM })
  assert.equal(await harness.settlement.markQueuedClaimStarted(RUN_CONTEXT, `  ${QUEUED_RUN}  `, "desktop_agent"), true)
  assert.deepEqual(harness.log, [
    ["settle", "start_claim", { workspaceId: "ws", conversationId: "conv", claimId: CLAIM.claimId, serverRunId: QUEUED_RUN, serverRunKind: "desktop_agent" }],
    ["dispatch", KEY, { type: "chat/setQueuedPrompts", prompts: [["cq_head", "sent"]] }],
  ])
  assert.deepEqual(harness.queuedPromptsRef.current, [], "the start's rows go to the run's conversation only")
  const after = harness.state.read(KEY)
  assert.equal(after.serverRunId, QUEUED_RUN)
  assert.equal(after.serverRunKind, "desktop_agent")
  assert.equal(await after.start, true, "the acknowledged start is remembered")
  assert.equal(after.observedRunId, QUEUED_RUN)
})

test("markQueuedClaimStarted: marking the same run again returns the remembered answer without asking again", async () => {
  const harness = createHarness()
  harness.state.hold(KEY, { claim: CLAIM })
  const first = harness.settlement.markQueuedClaimStarted(RUN_CONTEXT, QUEUED_RUN, "desktop_agent")
  const second = harness.settlement.markQueuedClaimStarted(RUN_CONTEXT, QUEUED_RUN, "desktop_agent")
  assert.deepEqual([await first, await second], [true, true])
  assert.equal(harness.names().filter((name) => name === "settle").length, 1)
})

test("markQueuedClaimStarted: a refused start forgets the remembered answer and the observed run, so the next mark asks again", async () => {
  const harness = createHarness({ settle: () => false })
  harness.state.hold(KEY, { claim: CLAIM })
  assert.equal(await harness.settlement.markQueuedClaimStarted(RUN_CONTEXT, QUEUED_RUN, "desktop_agent"), false)
  await flush()
  assert.equal(harness.state.read(KEY).start, null)
  assert.equal(harness.state.read(KEY).observedRunId, null)
  assert.equal(await harness.settlement.markQueuedClaimStarted(RUN_CONTEXT, QUEUED_RUN, "desktop_agent"), false)
  assert.equal(harness.names().filter((name) => name === "settle").length, 2)
})

// ── restoreClaimedQueueRun: a window takes over a queued run the server started ──

function installFakeWindow(t: { after: (fn: () => void) => void }) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window")
  const values = new Map<string, string>()
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => { values.set(key, value) },
        removeItem: (key: string) => { values.delete(key) },
      },
    },
  })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "window", previous)
    else delete (globalThis as { window?: unknown }).window
  })
}

const readRun = (status: string) => async (runId: string): Promise<RestoreResult> => ({ ok: true, projection: { runId, status } })

test("restoreClaimedQueueRun: a snapshot without a started claim takes over nothing", () => {
  for (const shape of [snapshot({ rows: ["cq_next"] }), snapshot({ claims: [startedClaim({ startedAt: null })] })]) {
    const harness = createHarness()
    harness.settlement.restoreClaimedQueueRun(shape, KEY, TICKET)
    assert.deepEqual(harness.log, [])
    assert.equal(harness.state.read(KEY).claim, null)
  }
})

test("restoreClaimedQueueRun: a ticket for another conversation or an old authority takes over nothing", () => {
  const foreign = createHarness()
  foreign.settlement.restoreClaimedQueueRun(snapshot({ claims: [startedClaim()] }), KEY, { ...TICKET, conversationKey: OTHER_KEY })
  assert.deepEqual(foreign.log, [])
  assert.equal(foreign.state.read(KEY).claim, null)

  const stale = createHarness()
  stale.setTicketCurrent(false)
  stale.settlement.restoreClaimedQueueRun(snapshot({ claims: [startedClaim()] }), KEY, TICKET)
  assert.deepEqual(stale.log, [])
  assert.equal(stale.state.read(KEY).claim, null)
})

test("restoreClaimedQueueRun: the claim of a run this window is still driving is not taken over twice", () => {
  const harness = createHarness({ inFlight: true })
  harness.state.hold(KEY, { claim: CLAIM })
  harness.settlement.restoreClaimedQueueRun(snapshot({ claims: [startedClaim()] }), KEY, TICKET)
  assert.deepEqual(harness.log, [])
  assert.equal(harness.state.read(KEY).serverRunId, null)
})

test("restoreClaimedQueueRun: a run this window already took over is not taken over again", async () => {
  const harness = createHarness({ restore: readRun("running") })
  const observed = snapshot({ claims: [startedClaim()] })
  harness.settlement.restoreClaimedQueueRun(observed, KEY, TICKET)
  await waitForFinish(harness)
  harness.settlement.restoreClaimedQueueRun(observed, KEY, TICKET)
  assert.deepEqual(harness.log, [["restore", QUEUED_RUN], ["projection", KEY, "running"], ["finish"]])
  assert.deepEqual(harness.state.read(KEY).claim, CLAIM)
  assert.equal(harness.state.read(KEY).observedRunId, QUEUED_RUN)
})

test("restoreClaimedQueueRun: nothing is recorded when the authority refuses a continuation", () => {
  const harness = createHarness({ continuationRefused: true })
  harness.settlement.restoreClaimedQueueRun(snapshot({ claims: [startedClaim()] }), KEY, TICKET)
  assert.deepEqual(harness.log, [])
  assert.deepEqual(harness.state.read(KEY), {
    claim: null, serverRunId: null, serverRunKind: null, start: null, observedRunId: null,
  })
})

test("restoreClaimedQueueRun: a claim of the retired agent loop is recorded, refused in words and released; a refused release lets a later snapshot retry", async () => {
  const released = createHarness({ settleSnapshot: snapshot({ rows: [] }) })
  released.settlement.restoreClaimedQueueRun(snapshot({ claims: [startedClaim({ serverRunKind: "agent_loop" })] }), KEY, TICKET)
  await waitForFinish(released)
  assert.deepEqual(released.log, [
    ["setError", createCodevalancheStudioMessage(RETIRED_AGENT_LOOP_MESSAGE_KEY)],
    ["settle", "release_claim", { workspaceId: "ws", conversationId: "conv", claimId: CLAIM.claimId, serverRunId: QUEUED_RUN }],
    ["dispatch", KEY, { type: "chat/setQueuedPrompts", prompts: [] }],
    ...outcomeCalls(false),
    ["finish"],
  ])
  assert.equal(released.state.read(KEY).claim, null)

  const refused = createHarness({ settle: () => false })
  refused.settlement.restoreClaimedQueueRun(snapshot({ claims: [startedClaim({ serverRunKind: "agent_loop" })] }), KEY, TICKET)
  await waitForFinish(refused)
  const after = refused.state.read(KEY)
  assert.equal(after.claim?.claimId, CLAIM.claimId, "the claim stays for a later snapshot")
  assert.equal(after.serverRunKind, "agent_loop")
  assert.equal(after.observedRunId, null, "and that snapshot may take the run over again")
})

test("restoreClaimedQueueRun: without a workspace folder the claim is recorded but its run is not followed", () => {
  const harness = createHarness({ rootDir: "" })
  harness.settlement.restoreClaimedQueueRun(snapshot({ claims: [startedClaim()] }), KEY, TICKET)
  assert.deepEqual(harness.log, [["finish"]])
  const after = harness.state.read(KEY)
  assert.equal(after.claim?.claimId, CLAIM.claimId)
  assert.equal(after.serverRunId, QUEUED_RUN)
  assert.equal(after.serverRunKind, "desktop_agent")
  assert.notEqual(after.start, null)
  assert.equal(after.observedRunId, null)
})

test("restoreClaimedQueueRun: a taken-over run is stored as the conversation's run and read once", async (t) => {
  installFakeWindow(t)
  const harness = createHarness({ restore: readRun("running") })
  harness.settlement.restoreClaimedQueueRun(snapshot({ claims: [startedClaim()] }), KEY, TICKET)
  await waitForFinish(harness)
  assert.equal(readStoredDesktopAgentRunId("ws", "conv", WORKSPACE_ROOT, TICKET.modelAuthorityIdentity), QUEUED_RUN)
  assert.deepEqual(harness.log, [["restore", QUEUED_RUN], ["projection", KEY, "running"], ["finish"]])
  const after = harness.state.read(KEY)
  assert.equal(after.claim?.claimId, CLAIM.claimId)
  assert.equal(after.observedRunId, QUEUED_RUN)
  assert.equal(await after.start, true, "a run the server started counts as acknowledged")
})

// A message queued with a file, answered at once: its run had ended before this
// window first read it, and the conversation showed neither it nor the answer.
test("restoreClaimedQueueRun: a run already ended at its first read asks for its turn; a live one is watched instead", async () => {
  for (const [status, asked] of [["finished", [QUEUED_RUN]], ["failed", [QUEUED_RUN]], ["cancelled", [QUEUED_RUN]], ["running", []]] as const) {
    for (const inFlight of [false, true]) {
      const ended: string[] = []
      const harness = createHarness({ inFlight, restore: readRun(status), settleSnapshot: snapshot({ rows: [] }), onUnwatchedRunEnded: runId => ended.push(runId) })
      harness.settlement.restoreClaimedQueueRun(snapshot({ claims: [startedClaim()] }), KEY, TICKET)
      await waitForFinish(harness)
      assert.deepEqual(ended, inFlight ? [] : [...asked], `${status}, driven here: ${inFlight}`)
    }
  }
})

test("restoreClaimedQueueRun: a taken-over run that finished completes its claim; one that failed or was stopped releases it", async () => {
  const finished = createHarness({ restore: readRun("finished") })
  finished.settlement.restoreClaimedQueueRun(snapshot({ claims: [startedClaim()] }), KEY, TICKET)
  await waitForFinish(finished)
  assert.deepEqual(finished.log, [
    ["restore", QUEUED_RUN],
    ["projection", KEY, "finished"],
    ["settle", "complete_claim", { workspaceId: "ws", conversationId: "conv", claimId: CLAIM.claimId, serverRunId: QUEUED_RUN }],
    ...outcomeCalls(true),
    ["finish"],
  ])

  for (const status of ["failed", "cancelled"] as const) {
    const ended = createHarness({ restore: readRun(status), settleSnapshot: snapshot({ rows: ["cq_next"], paused: true }) })
    ended.settlement.restoreClaimedQueueRun(snapshot({ claims: [startedClaim()] }), KEY, TICKET)
    await waitForFinish(ended)
    assert.deepEqual(ended.log.slice(0, 3), [
      ["restore", QUEUED_RUN],
      ["projection", KEY, status],
      ["settle", "release_claim", { workspaceId: "ws", conversationId: "conv", claimId: CLAIM.claimId, serverRunId: QUEUED_RUN }],
    ], status)
    assert.equal(ended.names().includes("toast"), status === "failed", `${status}: only a failure earns the Retry sentence`)
    assert.equal(ended.state.read(KEY).claim, null, status)
  }
})

test("restoreClaimedQueueRun: a late terminal receipt cannot prevent the successor claim from settling", { timeout: 10_000 }, async (t) => {
  const successorRun = "cwad_successor"
  const successorClaim = { ...CLAIM, rowId: "pqr_successor", claimId: "pqc_claim_successor", snapshotSha256: "b".repeat(64) }
  const firstSettleEntered = deferred<void>()
  const firstReceipt = deferred<boolean>()
  const successorRead = deferred<RestoreResult>()
  const successorTerminal = await readRun("finished")(successorRun)
  t.after(() => {
    firstReceipt.resolve(true)
    successorRead.resolve(successorTerminal)
  })

  const harness = createHarness({
    restore: runId => runId === successorRun ? successorRead.promise : readRun("finished")(runId),
    settle: request => {
      if (request.claim.claimId !== CLAIM.claimId) return true
      firstSettleEntered.resolve()
      return firstReceipt.promise
    },
  })
  const { settlement } = harness
  settlement.restoreClaimedQueueRun(snapshot({ claims: [startedClaim()] }), KEY, TICKET)
  await firstSettleEntered.promise

  // The committed completion freed the queue to start the next row while A's HTTP response was held.
  settlement.restoreClaimedQueueRun({
    ...snapshot({ claims: [startedClaim({ claim: successorClaim, serverRunId: successorRun })] }), sequence: 9,
  }, KEY, TICKET)
  assert.equal(harness.state.read(KEY).serverRunId, successorRun)
  assert.deepEqual(harness.log.filter(([kind]) => kind === "restore"), [["restore", QUEUED_RUN], ["restore", successorRun]])

  firstReceipt.resolve(true)
  await waitForFinish(harness)
  const successorAfterFirstReceipt = harness.state.read(KEY)
  const outcomesBeforeSuccessor = harness.log.filter(([kind]) => kind === "runState")
  successorRead.resolve(successorTerminal)
  await waitForFinish(harness, 2)

  assert.deepEqual(harness.log.filter(([kind]) => kind === "settle"), [
    ["settle", "complete_claim", { workspaceId: "ws", conversationId: "conv", claimId: CLAIM.claimId, serverRunId: QUEUED_RUN }],
    ["settle", "complete_claim", { workspaceId: "ws", conversationId: "conv", claimId: successorClaim.claimId, serverRunId: successorRun }],
  ])
  assert.equal(successorAfterFirstReceipt.serverRunId, successorRun)
  assert.deepEqual(outcomesBeforeSuccessor, [])
  assert.deepEqual(harness.log.filter(([kind]) => kind === "runState"), [["runState", "conv", "completed"]])
  assert.equal(harness.state.read(KEY).claim, null)
})

test("restoreClaimedQueueRun: a taken-over run still going or waiting for the person keeps its claim and settles nothing", async () => {
  for (const status of ["running", "waiting_user_input"]) {
    const harness = createHarness({ restore: readRun(status) })
    harness.settlement.restoreClaimedQueueRun(snapshot({ claims: [startedClaim()] }), KEY, TICKET)
    await waitForFinish(harness)
    assert.deepEqual(harness.log, [["restore", QUEUED_RUN], ["projection", KEY, status], ["finish"]], status)
    assert.equal(harness.state.read(KEY).claim?.claimId, CLAIM.claimId, status)
  }
})

test("restoreClaimedQueueRun: an unreadable run shows nothing and settles nothing; a run held at a subscription limit is shown", async () => {
  const unreadable = createHarness({ restore: async (runId) => ({ ok: false, projection: { runId, status: "failed" } }) })
  unreadable.settlement.restoreClaimedQueueRun(snapshot({ claims: [startedClaim()] }), KEY, TICKET)
  await waitForFinish(unreadable)
  assert.deepEqual(unreadable.log, [["restore", QUEUED_RUN], ["finish"]])
  assert.equal(unreadable.state.read(KEY).claim?.claimId, CLAIM.claimId)
  assert.equal(unreadable.state.read(KEY).observedRunId, QUEUED_RUN, "a failed read does not invite a second take-over")

  const atLimit = createHarness({
    restore: async (runId) => ({ ok: false, quotaCheckpoint: { provider: "codex" }, projection: { runId, status: "running" } }),
  })
  atLimit.settlement.restoreClaimedQueueRun(snapshot({ claims: [startedClaim()] }), KEY, TICKET)
  await waitForFinish(atLimit)
  assert.deepEqual(atLimit.log, [["restore", QUEUED_RUN], ["projection", KEY, "running"], ["finish"]])
})

test("restoreClaimedQueueRun: a read that throws lets a later snapshot try again; an answer after the authority changed is dropped", async () => {
  const throwing = createHarness({ restore: async () => { throw new Error("transport_unavailable") } })
  throwing.settlement.restoreClaimedQueueRun(snapshot({ claims: [startedClaim()] }), KEY, TICKET)
  await waitForFinish(throwing)
  assert.deepEqual(throwing.log, [["restore", QUEUED_RUN], ["finish"]])
  assert.equal(throwing.state.read(KEY).observedRunId, null)
  assert.equal(throwing.state.read(KEY).claim?.claimId, CLAIM.claimId)

  // The account or settings change while the read is on its way.
  let changeAuthority = () => {}
  const late = createHarness({
    restore: async (runId) => {
      changeAuthority()
      return { ok: true, projection: { runId, status: "finished" } }
    },
  })
  changeAuthority = () => late.setTicketCurrent(false)
  late.settlement.restoreClaimedQueueRun(snapshot({ claims: [startedClaim()] }), KEY, TICKET)
  await waitForFinish(late)
  assert.deepEqual(late.log, [["restore", QUEUED_RUN], ["finish"]], "no projection and no settlement for an old authority")
  assert.equal(late.state.read(KEY).observedRunId, QUEUED_RUN)

  let changeAuthorityThenFail = () => {}
  const lateThrow = createHarness({
    restore: async () => {
      changeAuthorityThenFail()
      throw new Error("transport_unavailable")
    },
  })
  changeAuthorityThenFail = () => lateThrow.setTicketCurrent(false)
  lateThrow.settlement.restoreClaimedQueueRun(snapshot({ claims: [startedClaim()] }), KEY, TICKET)
  await waitForFinish(lateThrow)
  assert.equal(lateThrow.state.read(KEY).observedRunId, QUEUED_RUN, "an old authority's failure changes nothing")
})

test("restoreClaimedQueueRun: the continuation is finished exactly once on every path", async (t) => {
  installFakeWindow(t)
  const paths: Array<[string, HarnessOptions, QueueServerRunKind]> = [
    ["retired agent loop", {}, "agent_loop"],
    ["no workspace folder", { rootDir: "" }, "desktop_agent"],
    ["finished", { restore: readRun("finished") }, "desktop_agent"],
    ["running", { restore: readRun("running") }, "desktop_agent"],
    ["unreadable", { restore: async (runId) => ({ ok: false, projection: { runId, status: "failed" } }) }, "desktop_agent"],
    ["throws", { restore: async () => { throw new Error("boom") } }, "desktop_agent"],
  ]
  for (const [what, options, serverRunKind] of paths) {
    const harness = createHarness(options)
    harness.settlement.restoreClaimedQueueRun(snapshot({ claims: [startedClaim({ serverRunKind })] }), KEY, TICKET)
    await waitForFinish(harness)
    assert.equal(harness.names().filter((name) => name === "finish").length, 1, what)
  }
})

// ── The claim ledger (step S1b): one record per conversation ────────────────

test("ledger: one record per conversation, adopted with its run, its kind and an acknowledged start, and forgotten at once", async () => {
  const ledger = createAgentChatQueueClaimLedger()
  assert.equal(ledger.get(KEY), null, "a new window holds no claim")
  const adopted = ledger.adoptStarted(KEY, { claim: CLAIM, serverRunId: QUEUED_RUN, serverRunKind: "desktop_agent" })
  assert.equal(ledger.get(KEY), adopted)
  assert.deepEqual(adopted, { claim: CLAIM, serverRunId: QUEUED_RUN, serverRunKind: "desktop_agent", observingRun: true })
  assert.equal(await ledger.startSettlements.get(KEY), true, "a run the server started is a start already acknowledged")
  assert.equal(ledger.get(OTHER_KEY), null, "one conversation's claim is not another's")
  assert.ok(Object.isFrozen(ledger.get(KEY)), "a record changes only through the ledger")

  ledger.forget(KEY)
  assert.equal(ledger.get(KEY), null)
  assert.equal(ledger.startSettlements.has(KEY), false, "the claim, its run and its start receipt go together")
})

test("ledger: binding a run changes only that conversation's record, and clear() forgets every conversation's", () => {
  const ledger = createAgentChatQueueClaimLedger()
  const otherClaim: AgentChatQueueHeadClaim = { ...CLAIM, rowId: "pqr_other", claimId: "pqc_claim_other" }
  ledger.hold(KEY, { claim: CLAIM })
  ledger.hold(OTHER_KEY, { claim: otherClaim })
  ledger.bindRun(KEY, QUEUED_RUN, "desktop_agent")
  assert.deepEqual(ledger.get(KEY), { claim: CLAIM, serverRunId: QUEUED_RUN, serverRunKind: "desktop_agent", observingRun: true })
  assert.deepEqual(ledger.get(OTHER_KEY), { claim: otherClaim }, "the other conversation's claim keeps no run")
  ledger.bindRun("ws:none", QUEUED_RUN, "desktop_agent")
  assert.equal(ledger.get("ws:none"), null, "without a held claim there is nothing to bind")

  ledger.startSettlements.set(KEY, Promise.resolve(true))
  ledger.startSettlements.set(OTHER_KEY, Promise.resolve(false))
  ledger.clear()
  assert.equal(ledger.get(KEY), null)
  assert.equal(ledger.get(OTHER_KEY), null)
  assert.equal(ledger.startSettlements.size, 0, "an account or settings change forgets every start receipt too")
})

function runningQueueRead(status: "running" | "finished" = "running") {
  return Response.json({
    ok: true, requestId: "fixture-queue-read", runId: QUEUED_RUN, events: [],
    state: { ...createEmptyCodevalancheChatKernelState(), runId: QUEUED_RUN, status,
      workspace: { id: "ws", conversationId: "conv", rootRef: "local:C:/fixture/ws" } },
  })
}

test("a real restore timeout lets the next queue snapshot recover the same admitted run", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const requests: { method: string; signal: AbortSignal }[] = []
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    assert.equal(path, `/api/codevalanche-desktop/agent/runs/${QUEUED_RUN}/events`)
    assert.ok(init?.signal)
    requests.push({ method: init.method ?? "GET", signal: init.signal })
    if (requests.length !== 1) return runningQueueRead()
    return new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true })
    })
  })
  const harness = createHarness({ useRestoreClient: true })
  const observed = snapshot({ claims: [startedClaim()] })
  harness.settlement.restoreClaimedQueueRun(observed, KEY, TICKET)
  harness.settlement.restoreClaimedQueueRun(observed, KEY, TICKET)
  assert.equal(requests.length, 1, "an in-flight read is still coalesced")
  t.mock.timers.tick(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)
  await waitForFinish(harness)
  assert.equal(requests[0].signal.aborted, true)
  assert.equal(harness.state.read(KEY).observedRunId, null, "typed reconnecting releases only the read")
  assert.equal(await harness.state.read(KEY).start, true)
  assert.equal(harness.state.read(KEY).claim?.claimId, CLAIM.claimId)
  assert.equal(requests.length, 1, "there is no autonomous retry")

  harness.settlement.restoreClaimedQueueRun(observed, KEY, TICKET)
  await waitForFinish(harness, 2)
  assert.deepEqual(requests.map(request => request.method), ["GET", "GET"])
  assert.deepEqual(harness.log, [["finish"], ["projection", KEY, "running"], ["finish"]])
  assert.equal(harness.state.read(KEY).observedRunId, QUEUED_RUN)
})

test("retiring the queue observation aborts its GET and drops a late terminal reply", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const pending = deferred<Response>()
  const signals: AbortSignal[] = []
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    assert.equal(path, `/api/codevalanche-desktop/agent/runs/${QUEUED_RUN}/events`)
    assert.equal(init?.method ?? "GET", "GET")
    assert.ok(init?.signal)
    signals.push(init.signal)
    return signals.length === 1 ? pending.promise : runningQueueRead()
  })
  const harness = createHarness({ useRestoreClient: true })
  const observed = snapshot({ claims: [startedClaim()] })
  harness.settlement.restoreClaimedQueueRun(observed, KEY, TICKET)
  harness.retireAuthority()
  assert.equal(signals[0].aborted, true, "retirement reaches the transport before the timeout")
  assert.equal(harness.state.read(KEY).observedRunId, null)
  harness.setTicketCurrent(true)
  harness.settlement.restoreClaimedQueueRun(observed, KEY, { ...TICKET, modelAuthorityEpoch: "identity-a:1" })
  await waitForFinish(harness)
  pending.resolve(runningQueueRead("finished"))
  await waitForFinish(harness, 2)
  assert.equal(harness.state.read(KEY).observedRunId, QUEUED_RUN)
  assert.equal(signals.length, 2)
  assert.deepEqual(harness.log, [["projection", KEY, "running"], ["finish"], ["finish"]])
})
