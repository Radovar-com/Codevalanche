import "../helpers/codevalancheLocalizationTestBundles.mts"
import assert from "node:assert/strict"
import test from "node:test"

import { createCodevalancheTranslator } from "../../lib/localization/codevalancheLocaleMessages.ts"
import { buildCodevalancheAgentStudioProjection } from "../../lib/agent/codevalancheAgentStudioProjection.ts"
import { createEmptyCodevalancheChatKernelState as createEmptyCodevalancheAgentRunState } from "../../lib/agent/codevalancheAgentRunStateHelpers.ts"

import {
  createAgentChatGoalControl,
  type AgentChatGoalControlDeps,
} from "../../app/studio/_components/containers/agentChatGoalControl.ts"
import {
  cancelCodevalancheDesktopAgentRun,
  type CancelCodevalancheDesktopAgentRunInput,
} from "../../app/studio/_components/containers/agentChatDesktopRunCancel.ts"

/**
 * MANDATE 18.1 — "Goal paused" is a claim about the RUN, not about the button.
 *
 * Two independent halves produced the same lie on 23df42308:
 *
 *  1. `AgentChatContainer.tsx:1989` handed the goal controller a
 *     `stopActiveRun` that discarded `handleStopAgentRun()`'s promise, and the
 *     controller called it without awaiting. A Stop still waiting on the
 *     authoritative cancel therefore posted `pause_goal` and toasted
 *     "Goal paused" while the native run was still writing files.
 *  2. `useCodevalancheDesktopAgentRunActions` reported a REFUSED native
 *     cancellation through `setError` but returned normally and dispatched
 *     `chat/setRunning isRunning:false` in its `finally`. The goal controller
 *     then cleared that error (`setError(null)` before the post) and toasted
 *     "Goal paused" over a run that had refused to stop.
 *
 * The repair is one typed outcome — confirmed / pending / failed — produced by
 * the cancellation owner, awaited by the goal controller, and distinguished in
 * what the user is told.
 */

const ACTIVE_GOAL = {
  id: "goal-1",
  status: "active",
  runId: "run-goal",
  updatedAt: "2026-09-13T09:00:00.000Z",
  controlState: "running",
  controlRevision: 7,
} as const

type Recorded =
  | { kind: "post"; action: string }
  | { kind: "stopRun" }
  | { kind: "cancelDesktopRun" }
  | { kind: "toast"; message: string }
  | { kind: "error"; message: unknown }
  | { kind: "clearError" }

function createHarness(overrides: Partial<{
  isRunningAgent: boolean
  canCancelDesktopRun: boolean
  stopActiveRun: AgentChatGoalControlDeps["stopActiveRun"]
  cancelDesktopRun: AgentChatGoalControlDeps["cancelDesktopRun"]
}> = {}) {
  const log: Recorded[] = []
  const goalPosts: Array<{ conversationId: string; action: Record<string, unknown> }> = []
  const deps: AgentChatGoalControlDeps = {
    state: { pendingOperationId: null, retryIntent: null },
    captureScope: () => ({ workspaceId: "ws", conversationId: "conversation-a", visitGeneration: 1 }),
    isScopeCurrent: () => true,
    readActiveGoal: () => ACTIVE_GOAL as never,
    readConversationId: () => "conversation-a",
    readIsRunningAgent: () => overrides.isRunningAgent ?? false,
    readIsRunActive: () => false,
    readDesktopRunId: () => "run-goal",
    readCanCancelDesktopRun: () => overrides.canCancelDesktopRun ?? false,
    hasBlockingExclusiveRun: () => false,
    stopActiveRun: (target) => {
      log.push({ kind: "stopRun" })
      return overrides.stopActiveRun?.(target)
    },
    cancelDesktopRun: async (target) => {
      log.push({ kind: "cancelDesktopRun" })
      return await (overrides.cancelDesktopRun?.(target) ?? Promise.resolve({ status: "confirmed" as const }))
    },
    setGoalActionPending: () => {},
    setStudioFeedbackToast: (toast) => { log.push({ kind: "toast", message: toast.message }) },
    setError: (message) => {
      log.push(message === null ? { kind: "clearError" } : { kind: "error", message })
    },
    focusComposer: () => {},
    postGoalAction: async (conversationId, action) => {
      goalPosts.push({ conversationId, action })
      log.push({ kind: "post", action: String((action as { action?: unknown }).action) })
      return { ok: true, goals: [] } as never
    },
  }
  return { control: createAgentChatGoalControl(deps), log, goalPosts }
}

test("a pause does not post or toast while the Stop it asked for is still unresolved", async () => {
  let releaseStop = () => {}
  const stopped = new Promise<void>((resolve) => { releaseStop = resolve })
  const harness = createHarness({ isRunningAgent: true, stopActiveRun: () => stopped })
  const pause = harness.control.pauseActiveGoal()
  // Give every already-scheduled microtask AND macrotask a turn: an unawaited
  // stop would have let the pause run to completion by now.
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(
    harness.log.filter((entry) => entry.kind === "post" || entry.kind === "toast"),
    [],
    "the goal must not move while the run stop is still in flight",
  )
  releaseStop()
  await pause
  assert.deepEqual(
    harness.log.filter((entry) => entry.kind === "post" || entry.kind === "toast"),
    [{ kind: "post", action: "pause_goal" }, { kind: "toast", message: "Goal paused" }],
  )
})

test("a REFUSED desktop cancellation refuses the pause and keeps the refusal visible", async () => {
  const harness = createHarness({
    canCancelDesktopRun: true,
    cancelDesktopRun: async () => ({ status: "failed", error: "run_not_found" }),
  })
  const outcome = await harness.control.pauseActiveGoal()
  assert.ok(outcome)
  assert.equal(outcome.ok, false)
  assert.equal(outcome.interruption, "failed")
  assert.equal(
    harness.log.some((entry) => entry.kind === "post"),
    false,
    "a goal must not be posted paused over a run that refused to stop",
  )
  assert.equal(
    harness.log.some((entry) => entry.kind === "toast"),
    false,
    "'Goal paused' is a claim the refused cancellation contradicts",
  )
  const error = harness.log.find((entry) => entry.kind === "error")
  assert.equal(error && "message" in error ? error.message : null, "run_not_found")
  assert.equal(
    harness.log.findIndex((entry) => entry.kind === "clearError") >
      harness.log.findIndex((entry) => entry.kind === "error"),
    false,
    "the cancellation error must not be cleared by the goal transition that follows it",
  )
})

test("an UNCONFIRMED cancellation pauses further work but says the run has not stopped", async () => {
  const harness = createHarness({
    canCancelDesktopRun: true,
    cancelDesktopRun: async () => ({ status: "pending" }),
  })
  const outcome = await harness.control.pauseActiveGoal()
  assert.ok(outcome)
  assert.equal(outcome.ok, true)
  assert.equal(outcome.interruption, "pending")
  // The durable hold is still recorded — pause must keep meaning "no further
  // continuations under this goal" even when the current run has not confirmed
  // it stopped. What changes is what the user is told.
  assert.deepEqual(
    harness.log.filter((entry) => entry.kind === "post").map((entry) => entry.action),
    ["pause_goal"],
  )
  const toast = harness.log.find((entry) => entry.kind === "toast")
  assert.equal(
    toast && "message" in toast ? toast.message : null,
    "Goal paused — the current run has not confirmed it stopped",
  )
})

test("stop refuses the same way, and a confirmed interruption still stops the goal", async () => {
  const refused = createHarness({
    canCancelDesktopRun: true,
    cancelDesktopRun: async () => ({ status: "failed", error: "cancel_refused" }),
  })
  const refusedOutcome = await refused.control.stopActiveGoal()
  assert.ok(refusedOutcome)
  assert.equal(refusedOutcome.ok, false)
  assert.equal(refused.log.some((entry) => entry.kind === "post"), false)

  const confirmed = createHarness({
    canCancelDesktopRun: true,
    cancelDesktopRun: async () => ({ status: "confirmed" }),
  })
  const confirmedOutcome = await confirmed.control.stopActiveGoal()
  assert.ok(confirmedOutcome)
  assert.equal(confirmedOutcome.ok, true)
  assert.equal(confirmedOutcome.interruption, "confirmed")
  assert.deepEqual(
    confirmed.log.filter((entry) => entry.kind === "post").map((entry) => entry.action),
    ["stop_goal"],
  )
  const toast = confirmed.log.find((entry) => entry.kind === "toast")
  assert.equal(toast && "message" in toast ? toast.message : null, "Goal stopped")
})

/* ------------------------------------------------------------------ */
/* The cancellation owner's half: what it returns, and what it claims. */
/* ------------------------------------------------------------------ */

type CancelDispatch = { conversationKey: string; action: { type: string; isRunning?: boolean } }

function cancelHarness(result: { ok: boolean; error?: string; status: string }) {
  const dispatched: CancelDispatch[] = []
  const errors: (string | null)[] = []
  const cancelCalls: Array<string | null> = []
  return {
    dispatched,
    errors,
    cancelCalls,
    run: (projection: CancelCodevalancheDesktopAgentRunInput["projection"] = { runId: "run-1", status: "running" } as never) => cancelCodevalancheDesktopAgentRun({
      projection,
      conversationKey: "workspace:conversation-a",
      isAuthorityCurrent: () => true,
      readRunningElapsedMs: () => 1_000,
      cancelRun: async (target) => {
        cancelCalls.push(target.runId)
        return {
          ok: result.ok,
          error: result.error ?? null,
          projection: { ...target, status: result.status } as never,
        }
      },
      setDesktopAgentProjection: () => {},
      refreshRunHistory: () => {},
      setError: (message) => { errors.push(message) },
      dispatchChatActionForConversation: (conversationKey, action) => {
        dispatched.push({ conversationKey, action: action as CancelDispatch["action"] })
      },
    }),
  }
}

test("goal pause reuses native cancellation already confirmed for the same run", async () => {
  const state = { ...createEmptyCodevalancheAgentRunState(), runId: ACTIVE_GOAL.runId, status: "running" as const }
  const rendered = buildCodevalancheAgentStudioProjection({ state })
  let projection = rendered
  const cancellation = cancelHarness({ ok: true, status: "cancelled" })
  const harness = createHarness({
    isRunningAgent: true,
    canCancelDesktopRun: true,
    stopActiveRun: (target) => {
      assert.equal(target.runId, ACTIVE_GOAL.runId)
      projection = { ...rendered, nativeRunStatus: "cancelled" }
    },
    cancelDesktopRun: (target) => {
      assert.equal(target.desktopRunId, projection.runId)
      return cancellation.run(projection)
    },
  })
  const outcome = await harness.control.pauseActiveGoal()
  assert.equal(outcome?.ok, true)
  assert.equal(outcome?.interruption, "confirmed")
  assert.deepEqual(harness.goalPosts.map(({ conversationId, action }) => ({
    conversationId, kind: action.action, goalId: action.goalId, runId: action.runId, revision: action.expectedControlRevision,
  })), [{ conversationId: "conversation-a", kind: "pause_goal", goalId: ACTIVE_GOAL.id, runId: ACTIVE_GOAL.runId, revision: 7 }])
  assert.deepEqual(cancellation.cancelCalls, [], "the native run is already cancelled before the goal fallback")
})

test("a refused native cancellation is reported failed and never re-enables the composer", async () => {
  const harness = cancelHarness({ ok: false, error: "cancel_refused", status: "running" })
  const outcome = await harness.run()
  // #191: the engine's own word is the fold's detail; the sentence is Codevalanche's.
  const refused = { sentence: createCodevalancheTranslator("en").t("studio.runRefusal.cancelFailed"), code: null, detail: "cancel_refused" }
  assert.deepEqual(outcome, { status: "failed", error: refused })
  assert.equal(
    harness.dispatched.some((entry) => entry.action.type === "chat/setRunning" && entry.action.isRunning === false),
    false,
    "a refused cancellation must not set the chat idle: the run is still writing",
  )
  assert.deepEqual(harness.errors.filter((message) => message !== null), [refused])
})

test("a confirmed native cancellation is reported confirmed and does set the chat idle", async () => {
  // Mandate C: acknowledged cancellation stays pending; existing terminal outcomes remain confirmed.
  for (const status of ["cancelled", "interrupted", "failed", "finished"]) {
    const harness = cancelHarness({ ok: true, status })
    const outcome = await harness.run()
    assert.deepEqual(outcome, { status: "confirmed" }, `${status} must count as confirmed`)
    assert.equal(
      harness.dispatched.some((entry) => entry.action.type === "chat/setRunning" && entry.action.isRunning === false),
      true,
    )
  }
})

test("an accepted cancel whose run is still running is pending, not confirmed", async () => {
  for (const status of ["running", "cancel_requested"]) {
    const harness = cancelHarness({ ok: true, status })
    const outcome = await harness.run()
    assert.equal(outcome.status, "pending", `${status} is not terminal cancellation`)
    assert.equal(
      harness.dispatched.some((entry) => entry.action.type === "chat/setRunning" && entry.action.isRunning === false),
      false,
      "an acknowledged but nonterminal cancel leaves the running truth alone",
    )
    assert.deepEqual(harness.errors.filter((message) => message !== null), [])
  }
})

test("no run to cancel is not a cancellation outcome at all", async () => {
  const outcome = await cancelCodevalancheDesktopAgentRun({
    projection: null,
    conversationKey: "workspace:conversation-a",
    isAuthorityCurrent: () => true,
    readRunningElapsedMs: () => 0,
    cancelRun: async () => { throw new Error("must not be called") },
    setDesktopAgentProjection: () => {},
    refreshRunHistory: () => {},
    setError: () => {},
    dispatchChatActionForConversation: () => {},
  })
  assert.deepEqual(outcome, { status: "not_required" })
})
