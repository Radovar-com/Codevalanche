import assert from "node:assert/strict"
import { composerStopTransport } from "../_helpers/composerStopTransport.mts"
import test, { mock } from "node:test"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

/** The visible turn is captured at the press, even when the queue has moved on. */

registerRepositoryImportResolution()

const OLD = "run_ab6-finished-at-10-44-54"
const QUEUED = "run_768-started-by-the-queue"
const PRESSED_AT = Date.parse("2026-11-12T10:45:00.000Z")
const context = { workspaceId: "cws_bank", conversationId: "cwc_foreign", conversationKey: "cws_bank:cwc_foreign", selectedPath: null, projectContext: null }

// The two boundaries are mocked once: a module is loaded once per test file.
type Cancel = { runId: string; pressedAtMs?: number; viewEpoch?: string; viewSeq?: number }
const recorded = { cancels: [] as Cancel[], pauses: [] as string[], answer: (): Record<string, unknown> => ({}) }
mock.module("../../app/studio/_components/containers/agentChatQueueAuthorityClient.ts", {
  namedExports: { pauseAgentChatConversationQueue: async ({ conversationId }: { conversationId: string }) => { recorded.pauses.push(conversationId) } },
})
mock.method(globalThis, "fetch", composerStopTransport(async (input: Cancel) => {
    recorded.cancels.push({ runId: input.runId, ...("pressedAtMs" in input ? { pressedAtMs: input.pressedAtMs } : {}),
      ...(input.viewEpoch === undefined ? {} : { viewEpoch: input.viewEpoch, viewSeq: input.viewSeq }) })
    return recorded.answer()
  }))

async function scenario(options: {
  answer: Record<string, unknown>
  goal?: boolean
  currentRunId?: string
  renderedRunId?: string
  composerTarget?: { runId: string; pressedAtMs: number }
  successorWhenAnswered?: boolean
  projectionOnly?: boolean
  runningWorkReceipt?: { runId: string | null; epoch: string; seq: number } | null
  requestOpen?: boolean
}) {
  const cancels: Cancel[] = recorded.cancels = []
  const pauses: string[] = recorded.pauses = []
  const { createAgentChatStopRunActions } = await import("../../app/studio/_components/containers/agentChatStopRunActions.ts")
  const { createAgentChatAdmissionCancelLatch } = await import("../../app/studio/_components/containers/agentChatRunReceipts.ts")
  const errors: unknown[] = []
  const presented: unknown[] = []
  const rendered = { runId: options.renderedRunId ?? OLD, status: "running_external_agent" }
  let projection = rendered
  let registryRunId = options.currentRunId ?? OLD
  recorded.answer = () => {
    if (options.successorWhenAnswered) {
      if (!options.projectionOnly) registryRunId = QUEUED
      projection = { ...rendered, runId: QUEUED }
    }
    return options.answer
  }
  const scope = { workspaceId: context.workspaceId, conversationId: context.conversationId, visitGeneration: 1 }
  const stop = createAgentChatStopRunActions({
    captureGoalScope: () => scope,
    isGoalScopeCurrent: () => true,
    getActiveRunContext: () => context,
    input: { setError: (message: unknown) => { if (message) errors.push(message) } },
    activeStudioRunRegistry: {
      getServerRunId: () => registryRunId,
      getController: () => options.requestOpen ? new AbortController() as never : null,
      abort: () => { presented.push("abort"); return true },
    },
    activeConversationKey: context.conversationKey,
    desktopAgentProjection: rendered as never,
    runningWorkReceipt: options.runningWorkReceipt,
    readDesktopAgentProjection: () => projection as never,
    setDesktopAgentProjection(next) { if (next?.runId) projection = { runId: next.runId, status: next.status } },
    dispatchChatActionForConversation: (_key, action) => { presented.push(action) },
    router: { refresh() {} },
    admissionCancelLatchRef: { current: createAgentChatAdmissionCancelLatch() },
    now: () => PRESSED_AT,
  })
  await stop.handleStopAgentRun(options.goal ? { scope, desktopRunId: QUEUED } as never : undefined, options.composerTarget)
  return { cancels, pauses, errors, presented, projection }
}

test("one press sends the run that was rendered, with its press time", async () => {
  const observed = await scenario({
    currentRunId: QUEUED,
    answer: { ok: false, error: `run_terminal:${OLD}:run.finished` },
  })
  assert.deepEqual(observed.cancels, [{ runId: OLD, pressedAtMs: PRESSED_AT }])
  assert.deepEqual(observed.errors, [])
  assert.ok(observed.pauses.includes(context.conversationId))
  assert.deepEqual(observed.presented, [])
})

test("a Stop receipt naming a different run cannot release the composer", async () => {
  const observed = await scenario({
    answer: { ok: true, state: { status: "cancelled" }, stoppedRunId: QUEUED },
    successorWhenAnswered: true,
  })
  assert.deepEqual(observed.cancels, [{ runId: OLD, pressedAtMs: PRESSED_AT }])
  assert.deepEqual(observed.presented, [])
  assert.equal(observed.projection.runId, QUEUED)
})

test("an ended response leaves the queued run's projection and controller alone", async () => {
  const observed = await scenario({
    answer: { ok: false, error: `run_terminal:${OLD}:run.finished` },
    successorWhenAnswered: true,
    projectionOnly: true,
  })
  assert.deepEqual(observed.cancels, [{ runId: OLD, pressedAtMs: PRESSED_AT }])
  assert.deepEqual(observed.errors, [])
  assert.deepEqual(observed.presented, [])
  assert.equal(observed.projection.runId, QUEUED)

  const composerTarget = { runId: OLD, pressedAtMs: PRESSED_AT - 250 }
  const fallback = await scenario({
    answer: { ok: false, error: `run_terminal:${OLD}:run.finished` },
    currentRunId: QUEUED,
    renderedRunId: QUEUED,
    composerTarget,
  })
  assert.deepEqual(fallback.cancels, [composerTarget])
  assert.deepEqual(fallback.presented, [])
  assert.deepEqual(fallback.projection, { runId: QUEUED, status: "running_external_agent" })
})

test("a goal's Stop keeps its explicit target and does not send a composer press", async () => {
  const observed = await scenario({ answer: { ok: false, error: `run_terminal:${QUEUED}:run.finished` }, goal: true })
  assert.deepEqual(observed.cancels, [{ runId: QUEUED }])
})

test("stream-bound Stop targets the rendered receipt and lets the engine decide whether to pause", async () => {
  const observed = await scenario({
    runningWorkReceipt: { runId: OLD, epoch: "epoch-a", seq: 4 }, currentRunId: QUEUED, renderedRunId: QUEUED,
    answer: { ok: false, error: `run_terminal:${OLD}:run.finished`, queuePause: { attempted: false, paused: false, error: null } },
  })
  assert.deepEqual(observed.cancels, [{ runId: OLD, pressedAtMs: PRESSED_AT, viewEpoch: "epoch-a", viewSeq: 4 }])
  assert.deepEqual(observed.pauses, [])
  assert.deepEqual(observed.presented, [])
})

test("stream-bound Stop without confirmed work leaves a stale projection and queue alone", async () => {
  const observed = await scenario({ runningWorkReceipt: { runId: null, epoch: "epoch-b", seq: 0 }, answer: { ok: true }, currentRunId: QUEUED, renderedRunId: QUEUED })
  assert.deepEqual(observed.cancels, [])
  assert.deepEqual(observed.pauses, [])
  assert.deepEqual(observed.presented, [])
})

// 1.1.78 (Maintainer's two-minute check): the composer showed no Stop for a running agent because the
// running-work stream had not listed the run yet. The composer now keeps Stop for that run, and
// Stop has to reach it: the open request's run while the stream lags, the rendered run while the
// stream has not loaded at all.
test("Stop reaches the open request's run while the stream has not listed it yet", async () => {
  const observed = await scenario({ runningWorkReceipt: { runId: null, epoch: "epoch-b", seq: 0 }, requestOpen: true,
    answer: { ok: true }, currentRunId: QUEUED, renderedRunId: QUEUED })
  assert.deepEqual(observed.cancels.map(cancel => cancel.runId), [QUEUED])
})

// 1.1.78.1 (proba Stop, S2): that Stop carried the stream image that did not list the run, the engine
// refused it as an invalid view (`stop_view_cursor_invalid`) and the agent kept working after the press.
test("Stop for a run the stream has not listed carries no stream image the engine would refuse", async () => {
  const observed = await scenario({ runningWorkReceipt: { runId: null, epoch: "epoch-b", seq: 0 }, requestOpen: true,
    answer: { ok: true }, currentRunId: QUEUED, renderedRunId: QUEUED })
  assert.deepEqual(observed.cancels, [{ runId: QUEUED, pressedAtMs: PRESSED_AT }])
})

test("Stop before the stream has loaded stops the rendered live run, as before the stream", async () => {
  const observed = await scenario({ runningWorkReceipt: null, answer: { ok: true }, currentRunId: QUEUED, renderedRunId: QUEUED })
  assert.deepEqual(observed.cancels.map(cancel => cancel.runId), [QUEUED])
})
