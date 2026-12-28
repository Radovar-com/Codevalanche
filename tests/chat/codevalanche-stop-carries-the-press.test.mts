// Stop carries both the rendered turn and the moment of the press.
import assert from "node:assert/strict"
import test from "node:test"

import { bindStudioFeedbackToastListener, type StudioFeedbackToastInput } from "../../app/_components/studioFeedbackToast.ts"
import { requestCodevalancheAgentRunCancel } from "../../lib/agent/codevalancheAgentProtocolClient.ts"
import { createEmptyCodevalancheChatKernelState as createEmptyCodevalancheAgentRunState } from "../../lib/agent/codevalancheAgentRunStateHelpers.ts"
import { buildCodevalancheAgentStudioProjection } from "../../lib/agent/codevalancheAgentStudioProjection.ts"
import { agentMessageRoutes } from "../../lib/generated/contracts/agent-message/index.ts"
import type { AgentMessageResponses } from "../../lib/agent/codevalancheAgentMessage.generated.ts"
import { translateCodevalancheStudio as studioT } from "../../lib/localization/codevalancheStudioLocalization.ts"
import { stopAgentChatDesktopRun } from "../../app/studio/_components/containers/agentChatRunReceipts.ts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

type Init = { method?: string; body?: string; signal?: AbortSignal }
const answer = (body: Record<string, unknown>) => ({ ok: true, status: 200, json: async () => body })
const timeout = () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" })
const isCodevalancheAgentRunCancelTimeout = (error: unknown) => (error as { name?: unknown } | null)?.name === "TimeoutError"

test("the Stop request carries when the person pressed, and a limit on how long it waits", async () => {
  const seen: Array<{ url: string; init: Init }> = []
  const pressedAtMs = Date.parse("2026-11-28T08:00:05.250Z")
  const response = await requestCodevalancheAgentRunCancel(
    { runId: "run_1", requestId: "req_0123456789ab", reason: "user", autoCancelIfSafe: true, pressedAtMs },
    (async (url: string, init?: Init) => { seen.push({ url, init: init ?? {} }); return answer({ ok: true, runId: "run_1", state: { status: "cancel_requested" } }) }) as never,
  )
  assert.equal(response.ok, true)
  assert.equal(seen.length, 1)
  assert.match(seen[0]!.url, /\/agent\/runs\/run_1\/cancel$/u)
  const body = JSON.parse(seen[0]!.init.body ?? "{}") as Record<string, unknown>
  assert.equal(body.pressedAt, "2026-11-28T08:00:05.250Z", "the press, as the engine's journal writes time")
  assert.equal(body.reason, "user")
  assert.equal(body.id, "req_0123456789ab")
  assert.ok(seen[0]!.init.signal instanceof AbortSignal, "the request is bounded")
})

test("without a press time the request says nothing about one; the engine then stops no other run", async () => {
  let body: Record<string, unknown> = {}
  await requestCodevalancheAgentRunCancel({ runId: "run_1" },
    (async (_url: string, init?: Init) => { body = JSON.parse(init?.body ?? "{}"); return answer({ ok: true, runId: "run_1" }) }) as never)
  assert.equal("pressedAt" in body, false)
})

test("the limit is real: a request the engine never answers ends by itself", async () => {
  const started = Date.now()
  await assert.rejects(
    requestCodevalancheAgentRunCancel({ runId: "run_1" },
      ((_url: string, init?: Init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason))
      })) as never, 40),
    (error: unknown) => isCodevalancheAgentRunCancelTimeout(error),
  )
  assert.ok(Date.now() - started < 2_000, "two bounded attempts, not a wait without end")
})

test("out of time: one silent retry of the SAME request, then the timeout reaches the caller", async () => {
  const bodies: string[] = []
  const once = await requestCodevalancheAgentRunCancel({ runId: "run_1", pressedAtMs: 1_000 },
    (async (_url: string, init?: Init) => {
      bodies.push(init?.body ?? "")
      if (bodies.length === 1) throw timeout()
      return answer({ ok: true, runId: "run_1", state: { status: "cancelled" } })
    }) as never)
  assert.equal(once.ok, true)
  assert.equal(bodies.length, 2)
  assert.equal(bodies[0], bodies[1], "same request id, same press: the engine judges the retry as it judged the first")

  let calls = 0
  await assert.rejects(
    requestCodevalancheAgentRunCancel({ runId: "run_1", pressedAtMs: 1_000 }, (async () => { calls += 1; throw timeout() }) as never),
    (error: unknown) => isCodevalancheAgentRunCancelTimeout(error),
  )
  assert.equal(calls, 2, "one retry, not a loop")

  let refused = 0
  await assert.rejects(
    requestCodevalancheAgentRunCancel({ runId: "run_1" }, (async () => { refused += 1; throw new TypeError("Failed to fetch") }) as never),
    /Failed to fetch/u,
  )
  assert.equal(refused, 1, "a broken connection is not retried here")
})

test("a Stop that ran out of time is said in the reader's sentence alone", async () => {
  const reads: unknown[] = []
  const outcome = await stopAgentChatDesktopRun({
    runId: "run_1", response: (async () => { throw timeout() })(),
    fetchImpl: async (url, init) => {
      reads.push([url, init?.method])
      return Response.json({ ok: false, requestId: "read" })
    },
  })
  assert.deepEqual(reads, [[agentMessageRoutes["runs.events"].path("run_1"), "GET"]])
  assert.deepEqual(outcome, { stopped: false, timedOut: true, error: { key: "studio.core.agentBackgroundWorkStoppedUnconfirmed" } })
})

for (const successorArrives of [false, true]) {
  test(`the action after a Stop timeout ${successorArrives ? "leaves a successor alone" : "retries the original press"}`, async t => {
    registerRepositoryImportResolution()
    const { createAgentChatAdmissionCancelLatch, createAgentChatStopRunActions } = await import("../../app/studio/_components/containers/agentChatStopRunActions.ts")
    const { createStudioActiveRunRegistry } = await import("../../app/studio/_components/containers/useStudioRunController.ts")
    const context = { workspaceId: "ws", conversationId: "conversation", conversationKey: "ws:conversation", selectedPath: null, projectContext: null }
    const scope = { workspaceId: context.workspaceId, conversationId: context.conversationId, visitGeneration: 1 }
    const runId = "run_1"
    const workspace = { id: context.workspaceId, conversationId: context.conversationId, rootRef: "local:C:/synthetic" }
    const runningState = { ...createEmptyCodevalancheAgentRunState(), runId, workspace, status: "running" as const }
    const registry = createStudioActiveRunRegistry()
    const controller = new AbortController()
    assert.equal(registry.register(context, { kind: "exclusive", controller }), true)
    assert.equal(registry.setServerRunId(context.conversationKey, runId), true)
    let projected = buildCodevalancheAgentStudioProjection({ state: runningState })
    const notices: StudioFeedbackToastInput[] = []
    t.after(bindStudioFeedbackToastListener(notice => notices.push(notice)))
    const deadlines: AbortController[] = []
    t.mock.method(AbortSignal, "timeout", (ms: number) => {
      assert.equal(ms, 8_000)
      const deadline = new AbortController()
      deadlines.push(deadline)
      return deadline.signal
    })
    const calls: Array<{ url: string; method: string | undefined; body: string }> = []
    const cancelPath = agentMessageRoutes["runs.cancel"].path(runId)
    const resultPath = agentMessageRoutes["runs.events"].path(runId)
    const reads: unknown[] = []
    t.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) => {
      if (url.startsWith(`${agentMessageRoutes["promptQueue.read"].path(context.workspaceId)}?`)) {
        return Promise.resolve(Response.json({ ok: true, snapshot: { dispatchPaused: true, dispatchPauseReason: "stopped" } }))
      }
      if (url === resultPath) {
        reads.push([calls.length, init?.method, init?.body])
        return Promise.resolve(Response.json({ ok: true, requestId: "read", runId, state: runningState, events: [] }))
      }
      calls.push({ url, method: init?.method, body: String(init?.body) })
      assert.equal(url, cancelPath)
      if (calls.length <= 2) {
        return new Promise<never>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })
        })
      }
      return Promise.resolve(Response.json({
        requestId: "fixture-stop", ok: true, runId, stoppedRunId: runId,
        state: { ...runningState, status: "cancelled" }, queuePause: { attempted: true, paused: true, error: null },
      } satisfies AgentMessageResponses["runs.cancel"]))
    })
    const stop = createAgentChatStopRunActions({
      captureGoalScope: () => scope, isGoalScopeCurrent: candidate => candidate === scope,
      getActiveRunContext: () => context, input: { setError() {} }, activeStudioRunRegistry: registry,
      activeConversationKey: context.conversationKey, desktopAgentProjection: projected,
      readDesktopAgentProjection: () => projected,
      setDesktopAgentProjection: next => { if (next) projected = next },
      dispatchChatActionForConversation() {}, router: { refresh() {} },
      admissionCancelLatchRef: { current: createAgentChatAdmissionCancelLatch() },
    })
    const requestId = "req_0123456789ab"
    const pressedAtMs = Date.parse("2026-11-28T08:00:05.250Z")
    const { readAgentChatPersonStops } = await import("../../app/studio/_components/containers/agentChatReturnedFollowUp.ts")
    const stopsBefore = readAgentChatPersonStops(context.conversationKey)
    const first = stop.handleStopAgentRun(undefined, { runId, pressedAtMs, requestId })
    assert.equal(readAgentChatPersonStops(context.conversationKey), stopsBefore + 1, "a message on its way knows of the press before the engine answers")
    assert.equal(calls.length, 1)
    deadlines[0]!.abort(timeout())
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(calls.length, 2)
    deadlines[1]!.abort(timeout())
    await first
    assert.deepEqual(reads, [[2, "GET", undefined]])
    assert.equal(controller.signal.aborted, false, "both timeouts leave the run attached")
    assert.equal(projected.status, "running")
    assert.deepEqual(calls, Array(2).fill({ url: cancelPath, method: "POST", body: calls[0]!.body }))
    assert.deepEqual(JSON.parse(calls[0]!.body), { id: requestId, pressedAt: new Date(pressedAtMs).toISOString(), reason: "user", autoCancelIfSafe: true })
    assert.equal(notices.length, 1)
    assert.equal(notices[0]!.message, studioT("studio.core.agentBackgroundWorkStoppedUnconfirmed"))
    assert.equal(notices[0]!.action?.label, studioT("studio.core.tryAgain"))

    const successor = new AbortController()
    if (successorArrives) {
      registry.unregister(context, controller)
      assert.equal(registry.register(context, { kind: "exclusive", controller: successor }), true)
      assert.equal(registry.setServerRunId(context.conversationKey, "run_2"), true)
      projected = buildCodevalancheAgentStudioProjection({ state: { ...runningState, runId: "run_2" } })
    }
    notices[0]!.action?.onClick()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(calls, Array(successorArrives ? 2 : 3).fill(calls[0]))
    assert.deepEqual(reads, [[2, "GET", undefined]])
    assert.equal(controller.signal.aborted, !successorArrives, "only the original run's terminal receipt releases that stream")
    assert.equal(successor.signal.aborted, false)
  })
}

test("Stop retries once when reply headers arrive but the body stalls", async () => {
  const bodies: string[] = []
  const cancelled = await requestCodevalancheAgentRunCancel(
    { runId: "run_1", pressedAtMs: 1_000 },
    async (_url, init) => {
      bodies.push(init?.body ?? "")
      if (bodies.length > 1) {
        return answer({ ok: true, runId: "run_1", state: { status: "cancelled" } })
      }
      const signal = init?.signal
      assert.ok(signal)
      return {
        ok: true,
        json: () => new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            reject(new DOMException("Response body aborted", "AbortError"))
          }, { once: true })
        }),
      }
    },
    40,
  )
  assert.equal(cancelled.ok, true)
  assert.equal(bodies.length, 2)
  assert.equal(bodies[0], bodies[1])

  let malformedAttempts = 0
  const malformed = await requestCodevalancheAgentRunCancel({ runId: "run_1" }, async () => {
    malformedAttempts += 1
    return { ok: true, json: async () => { throw new SyntaxError("Malformed JSON") } }
  })
  assert.equal(malformedAttempts, 1)
  assert.equal(malformed.error, "invalid_agent_protocol_response")
})

test("repeat Stop after losing its reply keeps the original press, and a late receipt leaves the successor alone", async t => {
  registerRepositoryImportResolution()
  const { createAgentChatAdmissionCancelLatch, createAgentChatStopRunActions } = await import("../../app/studio/_components/containers/agentChatStopRunActions.ts")
  const { createStudioActiveRunRegistry } = await import("../../app/studio/_components/containers/useStudioRunController.ts")
  const context = { workspaceId: "ws", conversationId: "thread", conversationKey: "ws:thread", selectedPath: null, projectContext: null }
  const scope = { workspaceId: context.workspaceId, conversationId: context.conversationId, visitGeneration: 1 }
  const originalId = "run_original"
  const successorId = "run_successor"
  const originalController = new AbortController()
  const successorController = new AbortController()
  const registry = createStudioActiveRunRegistry()
  assert.equal(registry.register(context, { kind: "exclusive", controller: originalController }), true)
  assert.equal(registry.setServerRunId(context.conversationKey, originalId), true)
  const state = { ...createEmptyCodevalancheAgentRunState(), runId: originalId, status: "running" as const }
  let projection = buildCodevalancheAgentStudioProjection({ state })
  const firstPressAt = Date.parse("2026-11-28T08:00:05.250Z")
  let now = firstPressAt
  const latch = { current: createAgentChatAdmissionCancelLatch() }
  const errors: unknown[] = []
  let refreshes = 0
  let idleActions = 0
  const render = () => createAgentChatStopRunActions({
    captureGoalScope: () => scope, isGoalScopeCurrent: candidate => candidate === scope,
    getActiveRunContext: () => context, input: { setError(message) { errors.push(message) } },
    activeStudioRunRegistry: registry, activeConversationKey: context.conversationKey, desktopAgentProjection: projection,
    readDesktopAgentProjection: () => projection, setDesktopAgentProjection: next => { if (next) projection = next },
    dispatchChatActionForConversation: () => { idleActions += 1 }, router: { refresh: () => { refreshes += 1 } },
    admissionCancelLatchRef: latch, now: () => now,
  })
  const lost = Promise.withResolvers<Response>()
  const late = Promise.withResolvers<Response>()
  const cancels: Array<[string, string | undefined, string]> = []
  const cancelPath = agentMessageRoutes["runs.cancel"].path(originalId)
  t.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) => {
    if (url.startsWith(`${agentMessageRoutes["promptQueue.read"].path(context.workspaceId)}?`)) {
      return Promise.resolve(Response.json({ ok: true, snapshot: { dispatchPaused: true, dispatchPauseReason: "stopped" } }))
    }
    cancels.push([url, init?.method, String(init?.body)])
    assert.equal(url, cancelPath)
    return cancels.length === 1 ? lost.promise : late.promise
  })

  const first = render().handleStopAgentRun()
  now += 1_000
  const second = render().handleStopAgentRun()
  assert.equal(cancels.length, 1, "a repeated press shares the request that is still in flight")
  lost.reject(new TypeError("connection reset after the engine received Stop"))
  await Promise.all([first, second])
  assert.equal(originalController.signal.aborted, false, "losing the reply cannot settle the turn")
  assert.equal(errors.length, 1)

  now += 5_000
  const repeated = render().handleStopAgentRun()
  assert.equal(cancels.length, 2)
  registry.unregister(context, originalController)
  assert.equal(registry.register(context, { kind: "exclusive", controller: successorController }), true)
  assert.equal(registry.setServerRunId(context.conversationKey, successorId), true)
  projection = buildCodevalancheAgentStudioProjection({ state: { ...state, runId: successorId } })
  const originalBody = JSON.parse(cancels[0]![2])
  late.resolve(Response.json({
    requestId: originalBody.id, ok: true, runId: originalId, stoppedRunId: originalId,
    state: { ...state, status: "cancelled" }, queuePause: { attempted: true, paused: true, error: null },
  } satisfies AgentMessageResponses["runs.cancel"]))
  await repeated

  assert.equal(originalBody.pressedAt, new Date(firstPressAt).toISOString())
  assert.deepEqual(cancels, [[cancelPath, "POST", cancels[0]![2]], [cancelPath, "POST", cancels[0]![2]]],
    "the retried Stop must name the same run, request id and press")
  assert.equal(successorController.signal.aborted, false)
  assert.equal(registry.getServerRunId(context.conversationKey), successorId)
  assert.equal(projection.runId, successorId)
  assert.equal(refreshes, 0)
  assert.equal(idleActions, 0)
})

test("only a Stop receipt for the requested run can retire the stream or dispose its queue", async () => {
  const disposed: string[] = []
  const disposeQueue = async (runId: string) => { disposed.push(runId) }
  for (const status of ["cancelled", "cancel_requested"]) {
    const foreign = await stopAgentChatDesktopRun({
      runId: "run_1",
      response: Promise.resolve({ ok: true, state: { status }, stoppedRunId: "run_2" }),
      disposeQueue,
    })
    assert.equal(foreign.stopped, false)
    assert.equal(foreign.pending, undefined)
    assert.deepEqual(foreign.error, { key: "studio.runRefusal.stopUnconfirmed" })
  }
  assert.deepEqual(disposed, [])
  const named = await stopAgentChatDesktopRun({
    runId: "run_1",
    response: Promise.resolve({ ok: true, state: { status: "cancelled" }, stoppedRunId: "run_1" }),
    disposeQueue,
  })
  assert.deepEqual(named, { stopped: true })
  assert.deepEqual(disposed, ["run_1"])
})
