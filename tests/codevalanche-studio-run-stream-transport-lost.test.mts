/**
 * Lot G — G1 (TR-03 🔴): A LOST CONNECTION IS NOT A FAILED RUN.
 *
 * `_build/audit-cod-20260926/TRACE/FINDINGS.txt` TR-03 (open since 10 Sep,
 * FAN-OUT-CONSTATARI-20260910.md:1270-1284). When the connection to the
 * background service broke mid-run -- the service restarting or crashing, which
 * the proxy holds requests 6 s for and the restart question promises can be
 * picked up again -- the window said the run FAILED:
 *  - a non-2xx on the run stream became `stream_run_failed_<status>`, an EOF
 *    whose log read failed `stream_run_no_final_response`, and both were given
 *    an invented `failed` projection (`buildFailedStudioClientResult`);
 *  - a dropped connection made `reader.read()` THROW, and the lifecycle's catch
 *    did the same and fired the "run failed" notification;
 * and the lifecycle removed the turn and put the prompt back ("Your prompt was
 * restored, so you can retry without retyping it.") while the agent kept working.
 * Sending again ran the whole task a second time.
 *
 * THE RULE NOW. Once the run has an id, a failure of the TRANSPORT says nothing
 * about the run: its entries stay, no status is invented, the prompt is not put
 * back, nothing says it failed, and the window follows the run to its real end.
 * A refusal that IS about the run (403, 404...) and the run's own verdict stay as
 * they were.
 */
import assert from "node:assert/strict"
import test from "node:test"
import { studioRunsPath, studioSendFrame, studioSendReceipt, studioSendResponse } from "./_helpers/codevalancheStudioSendFixture.mts"

import { isAbortError } from "../lib/ai/abort.ts"
import type { CodevalancheAgentEvent, CodevalancheAgentProviderResult } from "../lib/agent/codevalancheAgentPlatformKernel.ts"
import {
  createCodevalancheAgentRunOwner,
  createInMemoryCodevalancheAgentEventStore,
} from "../lib/agent/codevalancheAgentRunOwner.ts"
import { startCodevalancheAgentStudioExternalRun } from "../lib/agent/codevalancheAgentStudioClient.ts"
import type { CodevalancheAgentStudioProjection } from "../lib/agent/codevalancheAgentStudioProjection.ts"
import { runAgentChatDesktopProtocolLifecycle } from "../app/studio/_components/containers/agentChatDesktopProtocolRunLifecycle.ts"
import { applyAgentChatDesktopProtocolStreamEvent } from "../app/studio/_components/containers/agentChatRunEventHandlers.ts"
import { createStudioActiveRunRegistry } from "../app/studio/_components/containers/useStudioRunController.ts"
import {
  createInitialStudioState,
  studioReducer,
  type StudioAction,
  type StudioState,
} from "../app/studio/_state/studioReducer.ts"
import { createRunStreamSeats } from "../lib/client-runtime/codevalancheRunStreamSeatPlan.ts"
import { openAgentChatRunStreamSeat } from "../app/studio/_components/containers/agentChatRunStreamSeat.ts"
import { registerRepositoryImportResolution } from "./_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const RUN_ID = "run_1"
const ANSWER = "The tests pass."

/** A real run: its state while it works, and its finished state with the answer. */
async function realRun() {
  const store = createInMemoryCodevalancheAgentEventStore()
  let finish!: (result: CodevalancheAgentProviderResult) => void
  let tick = 0
  const owner = createCodevalancheAgentRunOwner({
    store,
    providers: {
      "external-agent": {
        id: "external-agent",
        transport: "in_process",
        execute: () => new Promise<CodevalancheAgentProviderResult>((resolve) => { finish = resolve }),
      },
    },
    now: () => `2026-09-26T02:00:${String(tick++).padStart(2, "0")}.000Z`,
    newId: (prefix) => (prefix === "run" ? RUN_ID : `${prefix}_1`),
    runtimeIdentity: { ownerId: "codevalanche-agent-run-owner", runtimeInstanceId: "11111111-1111-4111-8111-111111111111" },
  })
  owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo", conversationId: "cwc_transport" },
    engine: { selectedModelId: "codex:gpt-5", source: "manual" },
    permissionMode: "ask",
    permissionSnapshot: [{ scope: "fs.read", grant: "auto", boundary: "run" }],
  })
  owner.requestTool({
    capabilityId: "external_agent.run", providerId: "external-agent", toolCallId: `external_${RUN_ID}`,
    toolInput: { workspaceRoot: "C:/repo", prompt: "Run the tests.", selectedModelId: "codex:gpt-5" },
  })
  const running = owner.runNextActions()
  await new Promise((resolve) => setImmediate(resolve))
  const workingEvents = store.list(RUN_ID)
  const workingState = owner.replay()
  finish({ ok: true, output: { worktreePath: "C:/repo", exitCode: 0, diffArtifact: null, evidenceCount: 0, assistantMessage: ANSWER } })
  await running
  owner.finishRun()
  return { workingEvents, workingState, finishedEvents: store.list(RUN_ID), finishedState: owner.replay() }
}

type StreamEnd = "stays_open" | "connection_dropped" | "service_restarting_503" | "run_refused_403" | "gap_left_open"

/**
 * The background service as the window reaches it: the run starts, its stream
 * ends as `end` says, and the run's log cannot be read until `serviceBack()`.
 */
function service(run: Awaited<ReturnType<typeof realRun>>, end: StreamEnd) {
  let up = false
  let letGo = 0
  let working = false
  let paused = false
  const requests: string[] = []
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } })
  const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
    const path = String(url instanceof Request ? url.url : url)
    requests.push(`${init?.method ?? "GET"} ${path}`)
    if (path === studioRunsPath && init?.method === "POST") {
      const receipt = studioSendFrame("send_receipt", studioSendReceipt(
        init as Parameters<typeof studioSendReceipt>[0], RUN_ID, run.workingState,
      ))
      if (end === "service_restarting_503" || end === "run_refused_403") {
        const error = end === "service_restarting_503" ? "stream_run_failed_503" : "codevalanche_agent_run_forbidden"
        return studioSendResponse([
          receipt,
          ...run.workingEvents.map((event) => studioSendFrame("agent_event", event)),
          studioSendFrame("final_response", { requestId: "stream", ok: false, runId: RUN_ID, error,
            headSeq: run.workingEvents.at(-1)!.seq }),
        ].join(""))
      }
      const encoder = new TextEncoder()
      if (end === "gap_left_open") {
        // Lot fidelity F-C: the stream says it lagged, sends a later event and
        // ends, and the run's log cannot be read to close the hole
        // (`stream_run_incomplete_projection`).
        const first = run.workingEvents[0]!
        const last = run.workingEvents.at(-1)!
        const lagged = { runId: RUN_ID, logId: "log_1", fromSeq: first.seq + 1, toSeq: last.seq - 1, count: last.seq - first.seq - 1, recovery: "durable_replay_required" }
        const frames = [
          receipt,
          `event: agent_event\ndata: ${JSON.stringify(first)}\n\n`,
          `event: lagged\ndata: ${JSON.stringify(lagged)}\n\n`,
          `event: agent_event\ndata: ${JSON.stringify(last)}\n\n`,
        ]
        const gapBody = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const frame of frames) controller.enqueue(encoder.encode(frame))
            controller.close()
          },
        })
        return new Response(gapBody, { status: 200, headers: { "content-type": "text/event-stream" } })
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(receipt))
          for (const event of run.workingEvents) {
            controller.enqueue(encoder.encode(studioSendFrame("agent_event", event)))
          }
          if (end === "stays_open") {
            init.signal?.addEventListener("abort", () => { letGo += 1; controller.error(init.signal!.reason) }, { once: true })
            return
          }
          // The connection drops: the next read throws.
          setTimeout(() => controller.error(new TypeError("network: connection reset")), 20)
        },
      })
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    if (paused && init?.method === "POST") {
      return json({ requestId: "next", ok: false, runId: RUN_ID, error: "subscription_quota_exhausted", state: run.workingState, quotaCheckpoint: {
        checkpointId: "csq_1234567890abcdef1234567890abcdef12345678", status: "paused_quota", provider: "anthropic-cli",
        modelId: "claude:claude-sonnet-5", authRoute: "claude_subscription", resetAt: "2026-12-23T10:00:00.000Z",
        rateLimitType: "five_hour", resumePolicy: "redispatch_same_request", physicalAttemptCount: 1,
      } })
    }
    if (path.includes("/events")) {
      if (paused) {
        const call = run.workingState.toolCalls[0]!
        const state = { ...run.workingState, toolCalls: [{ ...call, status: "resolved", output: { codevalancheSubscriptionQuota: {
          format: "codevalanche-agent-subscription-quota/v1",
          details: { provider: "anthropic-cli", modelId: "claude:claude-sonnet-5", authRoute: "claude_subscription" },
        } } }] }
        return json({ requestId: "events", ok: true, runId: RUN_ID, state, events: run.workingEvents })
      }
      if (working) return json({ requestId: "events", ok: true, runId: RUN_ID, state: run.workingState, events: run.workingEvents })
      if (!up) throw new TypeError("network: the service is restarting")
      return json({ requestId: "events", ok: true, runId: RUN_ID, state: run.finishedState, events: run.finishedEvents })
    }
    throw new Error(`unexpected request: ${path}`)
  }
  return { fetchImpl, requests, serviceBack: () => { up = true; working = false }, answerWorking: () => { working = true }, pauseAtLimit: () => { paused = true }, letGo: () => letGo }
}

/** The Studio's lifecycle for one turn, driven by the real Studio client over `fetchImpl`. */
function turn(t: { after: (fn: () => void) => void }, fetchImpl: typeof fetch, openRunStreamSeat?: unknown) {
  const previousFetch = globalThis.fetch
  globalThis.fetch = fetchImpl as typeof fetch
  t.after(() => { globalThis.fetch = previousFetch })
  const conversationKey = "workspace_1:cwc_transport"
  const runContext = { workspaceId: "workspace_1", conversationId: "cwc_transport", conversationKey, selectedPath: null, projectContext: null }
  const draft = {
    id: "draft-transport", conversationId: runContext.conversationId, body: "Run the tests.", createdAt: "2026-09-26T02:00:00.000Z",
    attachments: [], attachmentBatchId: null, workspaceRevision: "revision", modelId: "codex:gpt-5",
    modelChoice: { driverId: "codex", connectionId: "connection-1", modelId: "gpt-5", harnessId: "codex" },
    reasoningEffort: "medium", mode: "chat",
  }
  const registry = createStudioActiveRunRegistry()
  let state: StudioState = createInitialStudioState({ previewSession: null })
  const dispatch = (_key: string, action: StudioAction) => { state = studioReducer(state, action) }
  const seen = {
    restoredDrafts: 0,
    failedNotices: 0,
    completedNotices: 0,
    errors: [] as string[],
    projections: [] as CodevalancheAgentStudioProjection[],
    outcomes: [] as boolean[],
  }
  const running = runAgentChatDesktopProtocolLifecycle({
    authoritySignal: new AbortController().signal,
    isModelAuthorityCurrent: () => true,
    draft, runContext, workspaceRoot: "C:/repo", workspaceName: "Transport", activeRunKind: "native_full",
    activeStudioRunRegistry: registry,
    getConversationChatState: () => state.chat,
    dispatchChatActionForConversation: dispatch,
    clearSubmittedComposerDraft() {}, clearSubmittedLocalChatAttachments() {},
    setError: (message: unknown) => { if (message) seen.errors.push(String(message)) },
    setStudioFeedbackToast() {},
    setDesktopAgentProjection: (projection: CodevalancheAgentStudioProjection | null) => { if (projection) seen.projections.push(projection) },
    onProjectionRestored() {}, refreshDesktopAgentRunHistory() {},
    abortAgentRunIfContextStale: () => false, throwIfAgentRunContextStale() {},
    isAgentRunContextCurrent: () => true,
    isAbortError,
    handleStreamEvent: (key: string, assistantEntryId: string, event: CodevalancheAgentEvent) =>
      applyAgentChatDesktopProtocolStreamEvent({
        conversationKey: key, assistantEntryId, event,
        getConversationChatState: () => state.chat,
        dispatchChatActionForConversation: dispatch,
      }),
    checkpointLocalChatEntries() {},
    clearCheckpointLocalChatEntries() {},
    removeTransientLocalChatEntries: (key: string, entryIds: string[]) => dispatch(key, { type: "chat/removeLocalEntries", entryIds }),
    restoreSubmittedDraftToComposer: () => { seen.restoredDrafts += 1 },
    persistLocalChatEntriesAndReplaceRegeneratedTurn: async () => true,
    routerRefresh() {},
    notifyRunCompleted: async () => { seen.completedNotices += 1 },
    notifyRunFailed: async () => { seen.failedNotices += 1 },
    writeDesktopAgentRunId() {},
    isCodexOrClaudeModel: () => true,
    readCodevalancheDesktopRateLimitNotice: async () => null,
    reportRunOutcome: async (_context: unknown, completed: boolean) => { seen.outcomes.push(completed) },
    startExternalRun: (options: Parameters<typeof startCodevalancheAgentStudioExternalRun>[0]) => startCodevalancheAgentStudioExternalRun(options),
    ...(openRunStreamSeat ? { openRunStreamSeat } : {}),
  } as never)
  return {
    running,
    seen,
    localEntries: () => state.chat.localEntries,
    stop: () => registry.abort(conversationKey, "user_cancelled"),
  }
}

async function until(check: () => boolean, ms: number) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline && !check()) await new Promise((resolve) => setTimeout(resolve, 10))
  return check()
}

test("a connection dropped mid-run is not a failure: the turn stays, the prompt stays sent, and the run is followed to its answer", async (t) => {
  const run = await realRun()
  const net = service(run, "connection_dropped")
  const studio = turn(t, net.fetchImpl as never)
  await until(() => net.requests.includes(`POST ${studioRunsPath}`), 2_000)
  await new Promise((resolve) => setTimeout(resolve, 300))

  // While the service is away: nothing says the run failed, nothing is put back.
  assert.equal(studio.seen.restoredDrafts, 0, "the prompt is not put back in the box: the run exists and may be working")
  assert.equal(studio.seen.failedNotices, 0, "no 'run failed' notification for a lost connection")
  assert.deepEqual(studio.seen.errors, [], "no error line")
  assert.equal(studio.seen.projections.some((projection) => projection.status === "failed"), false, "no invented failed status")
  assert.ok(studio.localEntries().some((entry) => entry.role === "assistant"), "the turn's answer entry stays on screen")
  assert.deepEqual(studio.seen.outcomes, [], "the turn is not reported over")

  // The service is back: the window was following the run, and shows its answer.
  net.serviceBack()
  await studio.running
  assert.equal(studio.seen.completedNotices, 1, "the run's real end is reported")
  assert.equal(studio.seen.failedNotices, 0)
  assert.equal(studio.seen.restoredDrafts, 0)
  assert.deepEqual(studio.seen.outcomes, [true])
})

test("a service restarting (503 on the run stream) is reconnecting, not a failed run", async (t) => {
  const run = await realRun()
  const net = service(run, "service_restarting_503")
  const studio = turn(t, net.fetchImpl as never)
  await until(() => net.requests.includes(`POST ${studioRunsPath}`), 2_000)
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(studio.seen.restoredDrafts, 0)
  assert.equal(studio.seen.failedNotices, 0)
  assert.deepEqual(studio.seen.errors, [])
  assert.equal(studio.seen.projections.some((projection) => projection.status === "failed"), false)
  assert.deepEqual(studio.seen.outcomes, [], "still following the run")

  // The person stops it while it reconnects: the Stop is the end, not a failure.
  studio.stop()
  await studio.running
  assert.equal(studio.seen.restoredDrafts, 0)
  assert.equal(studio.seen.failedNotices, 0)
})

// ui-1145 (owner, 9 Nov 2026): the run has an id, so the server keeps its
// prompt in the conversation; putting it back in the composer showed it twice.
test("a refusal that is about the run itself (403) is still said, and the prompt stays in the conversation only", async (t) => {
  const run = await realRun()
  const net = service(run, "run_refused_403")
  const studio = turn(t, net.fetchImpl as never)
  await studio.running
  assert.equal(studio.seen.restoredDrafts, 0, "not put back in the composer: the conversation already shows it")
  assert.equal(studio.seen.errors.length, 1)
})

test("the Studio client answers a lost connection with the run's id and no invented status", async () => {
  const run = await realRun()
  const net = service(run, "connection_dropped")
  const result = await startCodevalancheAgentStudioExternalRun({
    workspaceRoot: "C:/repo", prompt: "Run the tests.", conversationId: "cwc_transport", selectedModelId: "codex:gpt-5",
    fetchImpl: net.fetchImpl as never,
    onEvent: () => undefined,
  })
  assert.equal(result.runId, RUN_ID)
  assert.equal(result.ok, false)
  assert.equal((result as { transportLost?: boolean }).transportLost, true, "the answer says the connection was lost")
  assert.notEqual(result.projection.status, "failed", "nothing is said about the run")
})

/**
 * Lot fidelity F-C (9 Oct 2026): a hole in the run's events that this window
 * could not close (`stream_run_incomplete_projection`) is about what the window
 * could read, not about the run. It was read as the run's failure: the window
 * stopped following, put the prompt back while the run went on, and a second
 * Send started a second run.
 */
test("a stream whose hole the run's log could not close is a lost connection: the prompt stays sent and the run is followed to its answer", async (t) => {
  const run = await realRun()
  assert.ok(run.workingEvents.length >= 3, "the fixture streams a hole between two events")
  const net = service(run, "gap_left_open")
  const studio = turn(t, net.fetchImpl as never)
  await until(() => net.requests.includes(`POST ${studioRunsPath}`), 2_000)
  await new Promise((resolve) => setTimeout(resolve, 300))

  assert.equal(studio.seen.restoredDrafts, 0, "the prompt is not put back: the run exists and may be working")
  assert.equal(studio.seen.failedNotices, 0, "no 'run failed' notification")
  assert.deepEqual(studio.seen.errors, [], "no error line")
  assert.equal(studio.seen.projections.some((projection) => projection.status === "failed"), false, "no invented failed status")
  assert.deepEqual(studio.seen.outcomes, [], "still following the run")

  net.serviceBack()
  await studio.running
  assert.equal(studio.seen.completedNotices, 1, "the run's real end is reported")
  assert.equal(studio.seen.restoredDrafts, 0)
  assert.deepEqual(studio.seen.outcomes, [true])
  assert.equal(studio.localEntries().find((entry) => entry.role === "assistant")?.body, ANSWER, "and its answer is on screen")
})

test("the Studio client answers an unclosable hole with the run's id and no invented status", async () => {
  const run = await realRun()
  const net = service(run, "gap_left_open")
  const result = await startCodevalancheAgentStudioExternalRun({
    workspaceRoot: "C:/repo", prompt: "Run the tests.", conversationId: "cwc_transport", selectedModelId: "codex:gpt-5",
    fetchImpl: net.fetchImpl as never,
    onEvent: () => undefined,
  })
  assert.equal(result.runId, RUN_ID)
  assert.equal(result.ok, false)
  assert.equal((result as { transportLost?: boolean }).transportLost, true)
  assert.notEqual(result.projection.status, "failed")
})

/** The seats of one window, and what its running-work stream would tell. */
function offScreen() {
  const seats = createRunStreamSeats()
  const place = {}
  const told = new Set<() => void>()
  seats.show(place, "workspace_1:cwc_transport")
  return {
    leave: () => seats.show(place, "workspace_1:another"),
    tell: () => { for (const change of told) change() },
    watching: () => told.size,
    open: (input: Omit<Parameters<typeof openAgentChatRunStreamSeat>[0], "watchRun">) => openAgentChatRunStreamSeat({
      ...input, seats,
      watchRun: (_runId, change) => { told.add(change); return { healthy: () => true, release: () => { told.delete(change) } } },
    }),
  }
}

/** Everything already on its way has arrived; nothing here waits on a clock. */
async function settle() {
  for (let i = 0; i < 200; i += 1) await new Promise<void>((resolve) => setImmediate(resolve))
}

test("a conversation left while its agent works gives its connection back, and the run's end is known at once", async (t) => {
  const run = await realRun()
  const net = service(run, "stays_open")
  net.answerWorking()
  const window = offScreen()
  const studio = turn(t, net.fetchImpl as never, window.open)
  await until(() => studio.seen.projections.length > 0, 2_000)
  await settle()
  assert.equal(net.letGo(), 0, "on screen, the stream stays")

  window.leave()
  assert.ok(await until(() => net.letGo() === 1, 1_000), "off screen, its connection is free")
  assert.ok(await until(() => window.watching() === 1, 1_000))
  await settle()
  const reads = net.requests.length
  await settle()
  assert.equal(net.requests.length, reads, "nothing is asked while nothing changes")
  assert.deepEqual(studio.seen.outcomes, [])
  assert.deepEqual(studio.seen.errors, [])
  assert.equal(studio.seen.restoredDrafts, 0)

  net.serviceBack()
  const endedAt = Date.now()
  window.tell()
  await studio.running
  assert.ok(Date.now() - endedAt < 1_000, `the end took ${Date.now() - endedAt} ms`)
  assert.equal(studio.seen.completedNotices, 1, "said once")
  assert.equal(studio.seen.failedNotices, 0)
  assert.deepEqual(studio.seen.outcomes, [true])
  assert.equal(studio.localEntries().filter((entry) => entry.role === "assistant").length, 1)
  assert.equal(studio.localEntries().find((entry) => entry.role === "assistant")?.body, ANSWER, "the answer, once")
  assert.equal(window.watching(), 0, "nothing keeps watching a run that ended")
})

test("a Stop reaches a run that is followed off screen", async (t) => {
  const run = await realRun()
  const net = service(run, "stays_open")
  net.answerWorking()
  const window = offScreen()
  const studio = turn(t, net.fetchImpl as never, window.open)
  await until(() => studio.seen.projections.length > 0, 2_000)
  window.leave()
  await until(() => window.watching() === 1, 2_000)
  studio.stop()
  await studio.running
  assert.equal(studio.seen.failedNotices, 0)
  assert.equal(window.watching(), 0)
})

test("a usage limit reached off screen is said, and the run is not followed forever", async (t) => {
  const run = await realRun()
  const net = service(run, "stays_open")
  net.answerWorking()
  const window = offScreen()
  const studio = turn(t, net.fetchImpl as never, window.open)
  await until(() => studio.seen.projections.length > 0, 2_000)
  window.leave()
  await until(() => window.watching() === 1, 2_000)
  net.pauseAtLimit()
  window.tell()
  await studio.running
  assert.equal(studio.seen.errors.length, 1, "the limit is said once")
  assert.equal(studio.seen.completedNotices, 0, "it did not finish")
  assert.equal(window.watching(), 0)
})
