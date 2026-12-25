import assert from "node:assert/strict"
import test from "node:test"

import {
  createAgentChatGoalControl,
  type AgentChatGoalControlDeps,
} from "../../app/studio/_components/containers/agentChatGoalControl.ts"
// Lot E — E1 (R2 Phase 0): the container's family (the container and the modules moved out of it).
import { readAgentChatContainerFamilySources } from "../helpers/agentChatContainerSources.mts"

/**
 * PAUSE, RESUME, STOP AND COMPLETE, ONCE (Lot 7A.1).
 *
 * These four were container closures: each re-derived "is a run in flight",
 * "may this desktop run be cancelled" and "is this a draft" from its own
 * neighbouring locals, and the pending-action flag was raised and lowered in
 * two of them and forgotten in a third path. The orchestration moves out
 * whole, next to the goal posts it already used, and this suite pins the order
 * of operations and every refusal it must keep.
 */

const ACTIVE_GOAL = {
  id: "goal-1",
  status: "active",
  runId: "run-goal",
  updatedAt: "2026-09-12T09:00:00.000Z",
  controlState: "running",
} as const

type Recorded =
  | { kind: "post"; action: string; reason?: string; runId?: string; goalId?: string }
  | { kind: "stopRun" }
  | { kind: "cancelDesktopRun" }
  | { kind: "pending"; value: string | null }
  | { kind: "toast"; message: string }
  | { kind: "error"; message: unknown }
  | { kind: "focus" }

function createHarness(overrides: Partial<{
  activeGoal: typeof ACTIVE_GOAL | null
  conversationId: string
  isRunningAgent: boolean
  isRunActive: boolean
  desktopRunId: string | null
  canCancelDesktopRun: boolean
  hasBlockingExclusiveRun: boolean
  postOk: boolean
  postThrows: boolean
}> = {}) {
  const log: Recorded[] = []
  const deps: AgentChatGoalControlDeps = {
    state: { pendingOperationId: null, retryIntent: null },
    captureScope: () => ({ workspaceId: "ws", conversationId: overrides.conversationId ?? "conversation-a", visitGeneration: 1 }),
    isScopeCurrent: () => true,
    readActiveGoal: () => (overrides.activeGoal === undefined ? ACTIVE_GOAL : overrides.activeGoal) as never,
    readConversationId: () => overrides.conversationId ?? "conversation-a",
    readIsRunningAgent: () => overrides.isRunningAgent ?? false,
    readIsRunActive: () => overrides.isRunActive ?? false,
    readDesktopRunId: () => overrides.desktopRunId ?? null,
    readCanCancelDesktopRun: () => overrides.canCancelDesktopRun ?? false,
    hasBlockingExclusiveRun: () => overrides.hasBlockingExclusiveRun ?? false,
    stopActiveRun: () => { log.push({ kind: "stopRun" }) },
    // A confirmed cancellation: the interruption outcome the goal transition
    // requires before it may claim a pause (Lot D6, 18.1). The refusal and
    // pending cases live in codevalanche-studio-goal-pause-confirmed-stop.
    cancelDesktopRun: async () => {
      log.push({ kind: "cancelDesktopRun" })
      return { status: "confirmed" as const }
    },
    setGoalActionPending: (value) => { log.push({ kind: "pending", value }) },
    setStudioFeedbackToast: (toast) => { log.push({ kind: "toast", message: toast.message }) },
    // `setError(null)` is the clear every control does before posting; only a
    // raised refusal is interesting to the order under test.
    setError: (message) => { if (message !== null) log.push({ kind: "error", message }) },
    focusComposer: () => { log.push({ kind: "focus" }) },
    postGoalAction: async (conversationId, action) => {
      log.push({ kind: "post", ...(action as Record<string, string>) } as Recorded)
      if (overrides.postThrows) throw new Error("the network refused")
      return { ok: overrides.postOk ?? true, goals: [] } as never
    },
  }
  return { control: createAgentChatGoalControl(deps), log }
}

test("pause stops the run, cancels a cancellable desktop run, then pauses the goal", async () => {
  const harness = createHarness({ isRunningAgent: true, desktopRunId: "run-goal", canCancelDesktopRun: true })
  await harness.control.pauseActiveGoal()
  assert.deepEqual(harness.log.map((entry) => entry.kind), [
    "pending",
    "stopRun",
    "cancelDesktopRun",
    "post",
    "toast",
    "pending",
  ])
  const posted = harness.log.find((entry) => entry.kind === "post")
  assert.equal(posted && "action" in posted ? posted.action : null, "pause_goal")
  assert.equal(posted && "runId" in posted ? posted.runId : null, "run-goal")
  assert.deepEqual(
    harness.log.filter((entry) => entry.kind === "pending").map((entry) => "value" in entry ? entry.value : null),
    ["pause", null],
  )
})

test("pause with nothing running posts on its own and never touches the run", async () => {
  const harness = createHarness()
  await harness.control.pauseActiveGoal()
  assert.deepEqual(harness.log.map((entry) => entry.kind), ["pending", "post", "toast", "pending"])
})

test("a desktop run that cannot be cancelled is left alone", async () => {
  const harness = createHarness({ desktopRunId: "run-goal", canCancelDesktopRun: false })
  await harness.control.stopActiveGoal()
  assert.equal(harness.log.some((entry) => entry.kind === "cancelDesktopRun"), false)
  const posted = harness.log.find((entry) => entry.kind === "post")
  assert.equal(posted && "action" in posted ? posted.action : null, "stop_goal")
})

test("the projection's status alone decides the cancel, as it did in the container", async () => {
  // A cancellable projection that carries no run id is still cancelled: the
  // container's condition was `projection && canRequestGoalRunCancel(status)`,
  // and requiring an id here would quietly narrow which runs get stopped.
  const harness = createHarness({ desktopRunId: null, canCancelDesktopRun: true })
  await harness.control.pauseActiveGoal()
  assert.equal(harness.log.some((entry) => entry.kind === "cancelDesktopRun"), true)
  // With no projection run id the post falls back to the goal's own run.
  const posted = harness.log.find((entry) => entry.kind === "post")
  assert.equal(posted && "runId" in posted ? posted.runId : null, ACTIVE_GOAL.runId)
})

test("resume refuses while a run is active or blocking, and focuses the composer when it succeeds", async () => {
  const running = createHarness({ isRunActive: true })
  await running.control.resumeActiveGoal()
  assert.deepEqual(running.log.map((entry) => entry.kind), ["error"])
  const error = running.log[0]
  assert.deepEqual(error.kind === "error" ? error.message : null, {
    key: "studio.core.aRunIsAlreadyActiveWaitForItToFinishBeforeResumingThisGoal",
  })

  const blocked = createHarness({ hasBlockingExclusiveRun: true })
  await blocked.control.resumeActiveGoal()
  assert.deepEqual(blocked.log.map((entry) => entry.kind), ["error"])

  const free = createHarness()
  await free.control.resumeActiveGoal()
  assert.deepEqual(free.log.map((entry) => entry.kind), ["pending", "post", "toast", "focus", "pending"])
})

test("a refused post raises no toast and still lowers the pending flag", async () => {
  const harness = createHarness({ postOk: false })
  await harness.control.pauseActiveGoal()
  assert.deepEqual(harness.log.map((entry) => entry.kind), ["pending", "post", "pending"])
})

test("a draft conversation and a missing goal both refuse silently", async () => {
  for (const overrides of [{ conversationId: "draft-new" }, { activeGoal: null }]) {
    const harness = createHarness(overrides)
    assert.equal(await harness.control.pauseActiveGoal(), null)
    assert.equal(await harness.control.completeActiveGoal(), false)
    assert.deepEqual(harness.log, [])
  }
})

test("complete refuses while a run is in flight, and otherwise sends the whole attestation", async () => {
  const running = createHarness({ isRunActive: true })
  assert.equal(await running.control.completeActiveGoal(), false)
  assert.deepEqual(running.log.map((entry) => entry.kind), ["error"])
  const refusal = running.log[0]
  assert.deepEqual(refusal.kind === "error" ? refusal.message : null, {
    key: "studio.core.stopTheActiveRunBeforeMarkingThisGoalComplete",
  })

  const harness = createHarness()
  assert.equal(await harness.control.completeActiveGoal(), true)
  const posted = harness.log.find((entry) => entry.kind === "post") as Record<string, unknown>
  assert.equal(posted.action, "complete_goal")
  assert.equal(posted.goalId, ACTIVE_GOAL.id)
  assert.equal(posted.expectedUpdatedAt, ACTIVE_GOAL.updatedAt)
  assert.equal(posted.objectiveAchieved, true)
  assert.equal(posted.noRequiredWorkRemaining, true)
  assert.equal(posted.evidenceReviewed, true)
  assert.equal(typeof posted.summary, "string")
})

test("a thrown complete reports the error, returns false, and lowers the pending flag", async () => {
  const harness = createHarness({ postThrows: true })
  assert.equal(await harness.control.completeActiveGoal(), false)
  assert.deepEqual(harness.log.map((entry) => entry.kind), ["pending", "post", "error", "pending"])
  const reported = harness.log.find((entry) => entry.kind === "error")
  assert.equal(reported && "message" in reported ? reported.message : null, "the network refused")
})

test("the container no longer restates the goal control orchestration", () => {
  // Lot E — E1 (R2 Phase 0): the container and every module moved out of it.
  for (const { file, source: container } of readAgentChatContainerFamilySources()) {
    for (const restated of [
      "async function setActiveGoalControlState(",
      "async function handlePauseActiveGoal(",
      "async function handleResumeActiveGoal(",
      "async function handleStopActiveGoal(",
      "async function handleCompleteActiveGoal(",
    ]) {
      assert.equal(
        container.includes(restated),
        false,
        `${file} must not define ${restated}; the goal controller owns it`,
      )
    }
  }
})
