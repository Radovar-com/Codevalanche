/**
 * Lot G — G1 (TR-12 🟡): A FOLLOWED RUN THAT STOPS WAITING ENDS THE FOLLOW,
 * AND EACH END IS SAID AS WHAT IT WAS.
 *
 * `_build/audit-cod-20260926/TRACE/FINDINGS.txt` TR-12. When a turn's stream
 * ends before its run does, the Studio follows the run every 5 s until it ends
 * (`agentChatDesktopRunFollow.ts`). But:
 *  - `interrupted` was neither an end for the follow nor settled for the
 *    planner: a run that became interrupted -- a service restart under it --
 *    kept the composer "working" for up to 720 x 5 s while the run waited for
 *    the person's Continue, Verify, Repeat or Stop;
 *  - when the person then chose Continue, the run ended `cancelled` pointing at
 *    its new run, and the lifecycle fired the "run failed" notification, kept
 *    the turn with "The run was stopped." and toasted "Stopped before
 *    completion" -- the server wrote "It was continued in a new run.";
 *  - and ANY followed run that ended `cancelled` (a Stop from the Running panel
 *    or another window) fired the "run failed" notification (G1's 🟡 at TR-06).
 *
 * THE RULE NOW. `interrupted` ends the follow and settles the turn: the run's
 * row (drawn from its projection) asks the person, the turn the server wrote is
 * shown, and nothing says it failed or was stopped. Only a `failed` end
 * notifies a failure. A cancelled end carried by a new run is the server's
 * "continued" turn, not a Stop.
 */
import assert from "node:assert/strict"
import test from "node:test"

import { isAbortError } from "../lib/ai/abort.ts"
import type { CodevalancheAgentEvent, CodevalancheAgentProviderResult } from "../lib/agent/codevalancheAgentPlatformKernel.ts"
import {
  createCodevalancheAgentRunOwner,
  createInMemoryCodevalancheAgentEventStore,
} from "../lib/agent/codevalancheAgentRunOwner.ts"
import { replayCodevalancheAgentRun } from "../lib/agent/codevalancheAgentRunReplay.ts"
import { startCodevalancheAgentStudioExternalRun } from "../lib/agent/codevalancheAgentStudioClient.ts"
import type { CodevalancheAgentStudioProjection } from "../lib/agent/codevalancheAgentStudioProjection.ts"
import { runAgentChatDesktopProtocolLifecycle } from "../app/studio/_components/containers/agentChatDesktopProtocolRunLifecycle.ts"
import { planAgentChatDesktopRunReattachment } from "../app/studio/_components/containers/agentChatDesktopRunReattachment.ts"
import { AGENT_CHAT_DESKTOP_RUN_FOLLOW_MAX_ATTEMPTS } from "../app/studio/_components/containers/agentChatDesktopRunFollow.ts"
import { applyAgentChatDesktopProtocolStreamEvent } from "../app/studio/_components/containers/agentChatRunEventHandlers.ts"
import { createStudioActiveRunRegistry } from "../app/studio/_components/containers/useStudioRunController.ts"
import {
  createInitialStudioState,
  studioReducer,
  type StudioAction,
  type StudioState,
} from "../app/studio/_state/studioReducer.ts"
import { registerRepositoryImportResolution } from "./_helpers/sessionTestHelpers.mts"
import { studioRunsPath, studioSendFrame, studioSendReceipt, studioSendResponse } from "./_helpers/codevalancheStudioSendFixture.mts"

registerRepositoryImportResolution()

const RUN_ID = "run_tr12"
const NEXT_RUN_ID = "run_tr12_continued"
const STOP_TOAST = "Stopped before completion. Composer is ready for the next prompt."
const FOLLOW_POLL_MS = 5_000

/** What happens to the run on the server after its stream ended, and when (ms after the end). */
type Afterwards =
  | { kind: "interrupted_then_continued"; interruptAt: number; continueAt: number }
  | { kind: "continued_between_polls"; at: number }
  | { kind: "stopped_elsewhere"; at: number }
  | { kind: "still_running" }
  | { kind: "unreachable" }

/**
 * The service over a real run owner (in memory): the drive starts the harness
 * turn, the stream sends what the log holds and ends early, and the run then
 * changes on the server as `afterwards` says.
 */
function service(afterwards: Afterwards) {
  const store = createInMemoryCodevalancheAgentEventStore()
  let tick = 0
  let finishHarness!: (result: CodevalancheAgentProviderResult) => void
  const deps = (runtimeInstanceId: string) => ({
    store,
    providers: {
      "external-agent": {
        id: "external-agent",
        transport: "in_process" as const,
        execute: () => new Promise<CodevalancheAgentProviderResult>((resolve) => { finishHarness = resolve }),
      },
    },
    now: () => new Date(Date.parse("2026-09-26T06:00:00.000Z") + (tick++) * 1000).toISOString(),
    newId: (prefix: string) => (prefix === "run" ? RUN_ID : `${prefix}_${tick}`),
    runtimeIdentity: { ownerId: "codevalanche-agent-run-owner", runtimeInstanceId },
  })
  // The process that drove the run, and the one that finds it after a restart.
  const first = createCodevalancheAgentRunOwner(deps("33333333-3333-4333-8333-333333333333"))
  const afterRestart = () => {
    const owner = createCodevalancheAgentRunOwner(deps("44444444-4444-4444-8444-444444444444"))
    owner.resumeRun(RUN_ID)
    return owner
  }
  const status = () => replayCodevalancheAgentRun(store.list(RUN_ID)).status
  const later = (ms: number, fn: () => void) => { setTimeout(fn, ms) }
  let streamEnded = false
  let eventReads = 0
  const onStreamEnded = () => {
    streamEnded = true
    if (afterwards.kind === "still_running" || afterwards.kind === "unreachable") {
      // Nothing happens to the run: its harness never answers, and the stream stays gone.
    } else if (afterwards.kind === "interrupted_then_continued") {
      later(afterwards.interruptAt, () => afterRestart().reconcileInterruptedExternalAgentRun({ workerActive: false }))
      later(afterwards.continueAt, () => afterRestart().recoverInterruptedRun({ decision: "continue", handoffRunId: NEXT_RUN_ID }))
    } else if (afterwards.kind === "continued_between_polls") {
      later(afterwards.at, () => {
        afterRestart().reconcileInterruptedExternalAgentRun({ workerActive: false })
        afterRestart().recoverInterruptedRun({ decision: "continue", handoffRunId: NEXT_RUN_ID })
      })
    } else {
      // The Running panel's Stop: the cancel, then the harness ends on it.
      later(afterwards.at, () => {
        first.requestCancel({ autoCancelIfSafe: true, reason: "user" })
        finishHarness({ ok: false, error: { code: "codex_cli_turn_cancelled", message: "The turn was cancelled." } })
      })
    }
  }
  const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } })
  // 28 Nov 2026: since 20 Nov a Send is ONE request: the start, the prompt and the live journal share
  // its response (`startCodevalancheAgentStudioExternalRun`). This service answered the three requests
  // the client used to make, so every test here failed at the first one, before any follow began.
  const fetchImpl = async (url: string | URL | Request, init?: Parameters<typeof studioSendReceipt>[0]) => {
    const path = String(url instanceof Request ? url.url : url)
    if (path === studioRunsPath) {
      first.startRun({
        actor: { id: "local-user", kind: "local_user" },
        workspace: { id: "workspace_1", rootRef: "local:C:/repo", conversationId: "cwc_follow" },
        engine: { selectedModelId: "codex:gpt-5", source: "manual" },
        permissionMode: "ask",
        permissionSnapshot: [{ scope: "fs.read", grant: "auto", boundary: "run" }],
      })
      first.requestTool({
        capabilityId: "external_agent.run", providerId: "external-agent", toolCallId: `external_${RUN_ID}`,
        toolInput: { workspaceRoot: "C:/repo", prompt: "Migrate the database.", selectedModelId: "codex:gpt-5" },
      })
      void first.runNextActions().catch(() => undefined)
      await new Promise((resolve) => setImmediate(resolve))
      const encoder = new TextEncoder()
      const events = store.list(RUN_ID)
      const frames = [
        studioSendFrame("send_receipt", studioSendReceipt(init, RUN_ID, replayCodevalancheAgentRun(events))),
        ...events.map((event: CodevalancheAgentEvent) => studioSendFrame("agent_event", event)),
      ]
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const frame of frames) controller.enqueue(encoder.encode(frame))
          // The stream ends before the run does (a proxy recycle, a restart): no final response.
          controller.close()
          onStreamEnded()
        },
      })
      return studioSendResponse(body)
    }
    if (path.includes("/events")) {
      if (streamEnded) eventReads += 1
      if (afterwards.kind === "unreachable" && streamEnded) throw new Error("ECONNREFUSED")
      const events = store.list(RUN_ID)
      return json({ requestId: "events", ok: true, runId: RUN_ID, state: replayCodevalancheAgentRun(events), events })
    }
    throw new Error(`unexpected request: ${path}`)
  }
  return { fetchImpl, status, readsAfterStream: () => eventReads }
}

/** `drive` runs beside the lifecycle, for a test that must move the clock under it. */
async function followedTurn(t: { after: (fn: () => void) => void }, afterwards: Afterwards, drive?: (lifecycle: Promise<void>) => Promise<void>) {
  const net = service(afterwards)
  const previousFetch = globalThis.fetch
  globalThis.fetch = net.fetchImpl as typeof fetch
  t.after(() => { globalThis.fetch = previousFetch })
  const conversationKey = "workspace_1:cwc_follow"
  const runContext = { workspaceId: "workspace_1", conversationId: "cwc_follow", conversationKey, selectedPath: null, projectContext: null }
  const draft = {
    id: "draft-follow", conversationId: runContext.conversationId, body: "Migrate the database.", createdAt: "2026-09-26T06:00:00.000Z",
    attachments: [], attachmentBatchId: null, workspaceRevision: "revision", modelId: "codex:gpt-5",
    modelChoice: { driverId: "codex", connectionId: "connection-1", modelId: "gpt-5", harnessId: "codex" },
    reasoningEffort: "medium", mode: "chat",
  }
  const registry = createStudioActiveRunRegistry()
  let state: StudioState = createInitialStudioState({ previewSession: null })
  const dispatch = (_key: string, action: StudioAction) => { state = studioReducer(state, action) }
  const seen = {
    restoredDrafts: 0, failedNotices: 0, refreshes: 0,
    errors: [] as string[], toasts: [] as string[], outcomes: [] as boolean[],
    projections: [] as CodevalancheAgentStudioProjection[],
  }
  const startedAt = Date.now()
  const lifecycle = runAgentChatDesktopProtocolLifecycle({
    authoritySignal: new AbortController().signal,
    isModelAuthorityCurrent: () => true,
    draft, runContext, workspaceRoot: "C:/repo", workspaceName: "Follow", activeRunKind: "native_full",
    activeStudioRunRegistry: registry,
    getConversationChatState: () => state.chat,
    dispatchChatActionForConversation: dispatch,
    clearSubmittedComposerDraft() {}, clearSubmittedLocalChatAttachments() {},
    setError: (message: unknown) => { if (message) seen.errors.push(String(message)) },
    setStudioFeedbackToast: (toast: { message: string }) => { seen.toasts.push(toast.message) },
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
    routerRefresh: () => { seen.refreshes += 1 },
    notifyRunCompleted: async () => {},
    notifyRunFailed: async () => { seen.failedNotices += 1 },
    writeDesktopAgentRunId() {},
    isCodexOrClaudeModel: () => true,
    readCodevalancheDesktopRateLimitNotice: async () => null,
    reportRunOutcome: async (_context: unknown, completed: boolean) => { seen.outcomes.push(completed) },
    startExternalRun: (runOptions: Parameters<typeof startCodevalancheAgentStudioExternalRun>[0]) =>
      startCodevalancheAgentStudioExternalRun(runOptions),
  } as never)
  if (drive) await drive(lifecycle)
  await lifecycle
  return { seen, net, elapsedMs: Date.now() - startedAt, localEntries: () => state.chat.localEntries }
}

test("the planner does not follow a run that is already interrupted: it waits for the person, not for the server", () => {
  assert.deepEqual(planAgentChatDesktopRunReattachment({ runId: RUN_ID, status: "interrupted" }), { kind: "settled", reason: "status_settled" })
  assert.equal(planAgentChatDesktopRunReattachment({ runId: RUN_ID, status: "running" }).kind, "follow")
})

test("a followed run that becomes interrupted ends the follow at once: no failure, no stop, the turn the server wrote", async (t) => {
  const { seen, net, elapsedMs, localEntries } = await followedTurn(t, {
    kind: "interrupted_then_continued", interruptAt: 1_000, continueAt: FOLLOW_POLL_MS + 2_000,
  })
  assert.ok(elapsedMs < FOLLOW_POLL_MS + 2_000, `the follow ended at the first read that saw it interrupted (took ${elapsedMs} ms)`)
  assert.equal(seen.projections.at(-1)?.status, "interrupted", "the run's row (Continue, Verify, Repeat, Stop) is drawn from this projection")
  assert.equal(seen.failedNotices, 0, "an interrupted run is not a failed one")
  assert.deepEqual(seen.toasts, [], "nor a stopped one")
  assert.deepEqual(seen.errors, [])
  assert.equal(seen.restoredDrafts, 0, "the prompt was sent and ran; its row offers Continue")
  assert.ok(seen.refreshes >= 1, "the turn the server wrote is read")
  assert.equal(localEntries().some((entry) => entry.role === "assistant" && entry.status === "responding"), false, "nothing still writing")
  // Lot fidelity F-C: the turn the server wrote replaces the view's copy once it
  // is on the page; until then the prompt is not taken off the screen.
  assert.equal(localEntries().find((entry) => entry.role === "user")?.runId, RUN_ID, "the prompt stays, bound to the run, until the server's turn is read")
  assert.deepEqual(seen.outcomes, [false])
  await new Promise((resolve) => setTimeout(resolve, FOLLOW_POLL_MS + 2_500 - elapsedMs))
  assert.equal(net.status(), "cancelled", "(the person's Continue later ends the run on the server, pointing at its new run)")
})

test("a followed run carried to a new run by Continue ends as continued: no 'run failed', no 'Stopped'", async (t) => {
  const { seen, localEntries } = await followedTurn(t, { kind: "continued_between_polls", at: 1_000 })
  assert.equal(seen.projections.at(-1)?.status, "cancelled")
  assert.equal(seen.projections.at(-1)?.recovery?.handoffRunId, NEXT_RUN_ID)
  assert.equal(seen.failedNotices, 0, "no 'run failed' for a hand-off")
  assert.deepEqual(seen.toasts, [], "no 'Stopped before completion' for a hand-off")
  assert.equal(localEntries().some((entry) => entry.id === `desktop-stopped-assistant-${RUN_ID}`), false, "no 'The run was stopped.' turn")
  assert.ok(seen.refreshes >= 1, "the server's 'continued in a new run' turn is read")
  assert.equal(seen.restoredDrafts, 0)
})

test("a followed run stopped elsewhere keeps the stopped turn, and fires no 'run failed' notification", async (t) => {
  const { seen, net } = await followedTurn(t, { kind: "stopped_elsewhere", at: 1_000 })
  assert.equal(net.status(), "cancelled")
  assert.equal(seen.failedNotices, 0, "a Stop is not a failure")
  assert.deepEqual(seen.toasts, [STOP_TOAST], "the Stop's own words, as for any stopped turn")
  assert.equal(seen.restoredDrafts, 0)
})

/**
 * Live backlog I4 (c): THE FOLLOW'S BUDGET ENDS, THE RUN DOES NOT.
 *
 * The follow is bounded (720 reads, about an hour), but the run it follows is
 * not: the server keeps it, and the watched-run poll (`useAgentChatRunObservation`,
 * no wall-clock limit) takes the conversation over once the lifecycle lets go.
 * Saying "could not confirm this run's outcome" at that moment was wrong twice:
 * the run was live, and its row kept being drawn.
 */
async function moveFollowClock(t: { mock: { timers: { tick: (ms: number) => void } } }, lifecycle: Promise<void>) {
  let ended = false
  void lifecycle.then(() => { ended = true }, () => { ended = true })
  // Room for every read of the budget plus the ticks that land between two sleeps.
  for (let step = 0; step < AGENT_CHAT_DESKTOP_RUN_FOLLOW_MAX_ATTEMPTS * 4 && !ended; step += 1) {
    for (let turn = 0; turn < 4; turn += 1) await new Promise((resolve) => setImmediate(resolve))
    t.mock.timers.tick(FOLLOW_POLL_MS)
  }
}

test("a followed run still live when the follow's budget ends is left to the watched poll, with no 'could not confirm' error", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { seen, net } = await followedTurn(t, { kind: "still_running" }, (lifecycle) => moveFollowClock(t, lifecycle))
  assert.ok(net.readsAfterStream() >= AGENT_CHAT_DESKTOP_RUN_FOLLOW_MAX_ATTEMPTS, "the whole budget was spent reading a live run")
  assert.equal(net.status(), "running", "the run itself is untouched on the server")
  assert.deepEqual(seen.errors, [], "a live run is not an unconfirmed one")
  assert.deepEqual(seen.outcomes, [], "the turn is not settled: the run goes on and the watched poll draws it")
  assert.equal(seen.failedNotices, 0)
  assert.equal(seen.restoredDrafts, 0)
})

test("a follow that never read the run once still says it could not confirm the outcome", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { seen } = await followedTurn(t, { kind: "unreachable" }, (lifecycle) => moveFollowClock(t, lifecycle))
  assert.equal(seen.errors.length, 1)
  assert.match(seen.errors[0] ?? "", /could not confirm this run's outcome/)
  assert.deepEqual(seen.outcomes, [])
})
