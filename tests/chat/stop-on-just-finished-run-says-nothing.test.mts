import assert from "node:assert/strict"
import { composerStopTransport } from "../_helpers/composerStopTransport.mts"
import test, { mock } from "node:test"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

/**
 * Builder, 1.1.77.6, 28 Nov 2026 (treapta 1, "opresc"): Stop pressed on a run
 * that had just ended (a second press 200 ms after the first, or Stop as the
 * answer was being written) put up the red band "This run already finished.
 * There is nothing to stop." Nothing was wrong and nothing could be done, so
 * nothing is said; the screen reads the run's end at once. Same for a Claude
 * and a Codex turn: the server refuses both with `run_terminal:<run>:<event>`.
 */

registerRepositoryImportResolution()

const recorded = { cancels: [] as { runId: string; pressedAtMs?: number }[], refusal: "", queuePauses: 0 }
mock.module("../../app/studio/_components/containers/agentChatQueueAuthorityClient.ts", {
  namedExports: { pauseAgentChatConversationQueue: async () => { recorded.queuePauses += 1 } },
})
mock.method(globalThis, "fetch", composerStopTransport(async ({ runId, pressedAtMs }: { runId: string; pressedAtMs?: number }) => {
    recorded.cancels.push({ runId, pressedAtMs })
    return { ok: false, error: recorded.refusal }
  }))

const context = { workspaceId: "cws_day", conversationId: "cwc_day", conversationKey: "cws_day:cwc_day", selectedPath: null, projectContext: null }

async function pressStop(harness: "claude-code" | "codex", endedBy: string, successor?: string) {
  const runId = `run_${harness}_just_finished`
  const pressTime = Date.parse("2026-12-02T18:00:00.000Z")
  let clock = pressTime
  recorded.cancels = []
  recorded.queuePauses = 0
  recorded.refusal = `run_terminal:${runId}:${endedBy}`
  const { createAgentChatStopRunActions } = await import("../../app/studio/_components/containers/agentChatStopRunActions.ts")
  const { createAgentChatAdmissionCancelLatch } = await import("../../app/studio/_components/containers/agentChatRunReceipts.ts")
  const errors: unknown[] = [], projections: unknown[] = []
  const feedback: (string | null)[] = []
  let refreshes = 0
  const shown = { runId, status: "running_external_agent", harnessId: harness, summary: "Working" }
  let live = shown
  const scope = { workspaceId: context.workspaceId, conversationId: context.conversationId, visitGeneration: 1 }
  const stop = createAgentChatStopRunActions({
    captureGoalScope: () => scope,
    isGoalScopeCurrent: () => true,
    getActiveRunContext: () => context,
    input: { setError: (message: unknown) => { if (message) errors.push(message) } },
    activeStudioRunRegistry: { getServerRunId: () => live.runId, getController: () => null, abort: () => false } as never,
    activeConversationKey: context.conversationKey,
    desktopAgentProjection: shown as never,
    readDesktopAgentProjection: () => (projections.at(-1) ?? live) as never,
    setDesktopAgentProjection: (projection: unknown) => { projections.push(projection) },
    beginStopFeedback: (id) => {
      feedback.push(id)
      return () => { feedback.push(null) }
    },
    dispatchChatActionForConversation() {},
    router: { refresh() { refreshes += 1 } },
    admissionCancelLatchRef: { current: createAgentChatAdmissionCancelLatch() },
    now: () => clock,
  })
  if (successor) {
    const click = stop.handleStopAgentRun.captureVisiblePress?.()
    assert.ok(click, "the pointer press captures the visible run")
    live = { ...shown, runId: successor }
    clock += 50
    await click()
  } else {
    await stop.handleStopAgentRun()
  }
  return { runId, errors, projections, feedback, refreshes, pressTime, live, cancels: [...recorded.cancels], queuePauses: recorded.queuePauses }
}

for (const harness of ["claude-code", "codex"] as const) {
  for (const endedBy of ["run.finished", "run.cancelled", "run.failed"]) {
    test(`Stop on a ${harness} turn that just ended (${endedBy}) puts up no band and reads the end at once`, async () => {
      const pressed = await pressStop(harness, endedBy)
      assert.deepEqual(pressed.cancels, [{ runId: pressed.runId, pressedAtMs: pressed.pressTime }], "the press reached the server once")
      assert.deepEqual(pressed.errors, [], "no red band: there was nothing to stop")
      assert.deepEqual(pressed.feedback, [pressed.runId, null], "the press draws Canceling until the reply")
      assert.deepEqual(pressed.projections, [], "the motor retains ownership of run state")
      assert.equal(pressed.refreshes, 1, "the run's end is read now, not at the next poll")
    })
  }
}

test("a Stop pointer press retains A after B becomes visible before click", async () => {
  const pressed = await pressStop("codex", "run.finished", "run_b")
  assert.deepEqual(pressed.cancels, [{ runId: pressed.runId, pressedAtMs: pressed.pressTime }])
  assert.equal(pressed.queuePauses, 0)
  assert.equal(pressed.live.runId, "run_b")
  assert.deepEqual(pressed.projections, [])
})
