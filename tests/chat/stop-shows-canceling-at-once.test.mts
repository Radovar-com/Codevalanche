import assert from "node:assert/strict"
import { composerStopTransport } from "../_helpers/composerStopTransport.mts"
import test, { mock } from "node:test"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

/**
 * Coordinator, 28 Nov 2026: "when you press Stop the screen shows nothing
 * until the request arrives: it stays on 'Working…' and the Stop button".
 * The press must show at once without assigning a state to the server's run.
 */

registerRepositoryImportResolution()

const RUN = "run_stop-pressed-while-working"
const context = { workspaceId: "cws_day", conversationId: "cwc_day", conversationKey: "cws_day:cwc_day", selectedPath: null, projectContext: null }

const pending = { answer: null as null | ((value: unknown) => void) }
mock.module("../../app/studio/_components/containers/agentChatQueueAuthorityClient.ts", {
  namedExports: { pauseAgentChatConversationQueue: async () => {} },
})
mock.method(globalThis, "fetch", composerStopTransport(() => new Promise((resolve) => { pending.answer = resolve })))

async function pressStop(status: string) {
  const { createAgentChatStopRunActions } = await import("../../app/studio/_components/containers/agentChatStopRunActions.ts")
  const { createAgentChatAdmissionCancelLatch } = await import("../../app/studio/_components/containers/agentChatRunReceipts.ts")
  const shown: Array<{ status: string } | null> = []
  let feedbackRunId: string | null = null
  const errors: unknown[] = []
  const projection = { runId: RUN, status, pendingApproval: null, pendingUserQuestion: null }
  const scope = { workspaceId: context.workspaceId, conversationId: context.conversationId, visitGeneration: 1 }
  pending.answer = null
  const stop = createAgentChatStopRunActions({
    captureGoalScope: () => scope,
    isGoalScopeCurrent: () => true,
    getActiveRunContext: () => context,
    input: { setError: (message: unknown) => { if (message) errors.push(message) } },
    activeStudioRunRegistry: { getServerRunId: () => RUN, getController: () => null, abort: () => false } as never,
    activeConversationKey: context.conversationKey,
    desktopAgentProjection: projection as never,
    readDesktopAgentProjection: () => (shown.at(-1) ?? projection) as never,
    setDesktopAgentProjection: (next) => { shown.push(next as never) },
    beginStopFeedback: (runId) => {
      feedbackRunId = runId
      return () => { feedbackRunId = null }
    },
    dispatchChatActionForConversation() {}, router: { refresh() {} },
    admissionCancelLatchRef: { current: createAgentChatAdmissionCancelLatch() },
  })
  const done = stop.handleStopAgentRun()
  // Let the press reach the cancel request, which has not answered yet.
  for (let i = 0; i < 20 && !pending.answer; i += 1) await new Promise((resolve) => setImmediate(resolve))
  return { shown, errors, done, get feedbackRunId() { return feedbackRunId }, answer: (value: unknown) => pending.answer?.(value) }
}

test("Stop shows Canceling at once, before the cancel request answers", async () => {
  const press = await pressStop("running")
  assert.ok(pending.answer, "the cancel request is on its way and has not answered")
  assert.equal(press.feedbackRunId, RUN)
  assert.deepEqual(press.shown, [], "the request does not assign a state to the motor's run")
  const { buildCodevalancheResponseTimelineParts } = await import("../../app/studio/_components/codevalancheResponseTimelineModel.ts")
  const { presentAgentChatStopFeedback } = await import("../../app/studio/_components/containers/agentChatStopFeedback.ts")
  const runningTimeline = {
    runHistory: [], isRunningAgent: true, runningMode: "write" as const, runningStatusLabel: "",
    runningElapsedMs: 2000, runningReviewCompare: null, workspaceRevisionNotice: null,
  }
  const statusForRun = (runId: string) => presentAgentChatStopFeedback(
    { runId, status: "running", childActivities: [] } as never, press.feedbackRunId, false,
  )
  const liveRow = buildCodevalancheResponseTimelineParts({
    ...runningTimeline, ...statusForRun(RUN),
  }).find((part) => part.kind === "live")
  assert.equal(liveRow?.label, "Canceling")
  assert.equal(liveRow?.canCancel, false)
  assert.deepEqual(buildCodevalancheResponseTimelineParts({
    ...runningTimeline, ...statusForRun("run_next"),
  }), [], "the queued successor never inherits feedback from the earlier press")
  press.answer({ ok: true, state: { status: "cancelled" } })
  await press.done
  assert.deepEqual(press.errors, [])
})

test("a refused Stop clears the button feedback and presents the refusal", async () => {
  const press = await pressStop("running_external_agent")
  press.answer({ ok: false, error: "cancel_refused" })
  await press.done
  assert.equal(press.feedbackRunId, null)
  assert.deepEqual(press.shown, [])
  assert.equal(press.errors.length, 1)
})

test("a run already canceling, or not live, is not drawn again", async () => {
  for (const status of ["cancel_requested", "finished"]) {
    const press = await pressStop(status)
    press.answer({ ok: true, state: { status: "cancelled" } })
    await press.done
    assert.equal(press.feedbackRunId, null, status)
    assert.deepEqual(press.shown, [], status)
  }
})
