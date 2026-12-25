import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
import { operationContracts } from "../../lib/generated/contracts/agent-actions/index.ts"
import { agentMessageRoutes } from "../../lib/generated/contracts/agent-message/index.ts"
import { createEmptyCodevalancheChatKernelState } from "../../lib/agent/codevalancheAgentRunStateHelpers.ts"
import { buildCodevalancheAgentStudioProjection } from "../../lib/agent/codevalancheAgentStudioProjection.ts"

registerRepositoryImportResolution()
const { forceStopCodevalancheHostLoadRun } = await import("../../app/studio/_components/codevalancheHostLoadForceStop.ts")
const { cancelCodevalancheAgentStudioRun } = await import("../../lib/agent/codevalancheAgentStudioClient.ts")
const { cancelCodevalancheDesktopAgentRun } = await import("../../app/studio/_components/containers/agentChatDesktopRunCancel.ts")
const { createStudioActiveRunRegistry } = await import("../../app/studio/_components/containers/useStudioRunController.ts")
const { createAgentChatAdmissionCancelLatch, createAgentChatStopRunActions } =
  await import("../../app/studio/_components/containers/agentChatStopRunActions.ts")

const runId = "run_stop_fixture"
const context = { workspaceId: "ws", conversationId: "thread", conversationKey: "ws:thread", selectedPath: null, projectContext: null }
const scope = { workspaceId: context.workspaceId, conversationId: context.conversationId, visitGeneration: 1 }
const target = { ...createEmptyCodevalancheChatKernelState(), runId, status: "running" as const }
const cancelled = { ...target, status: "cancelled" as const }
const requested = { ...target, status: "cancel_requested" as const, cancelRequested: true }
const queuePause = { attempted: true, paused: true, error: null }
const receipt = { ok: true, requestId: "reply", runId, stoppedRunId: runId, state: cancelled, queuePause }
const ack = { ok: true, requestId: "ack", runId, state: requested, queuePause }
const events = { ok: true, requestId: "read", runId, state: cancelled, events: [] }
const post = agentMessageRoutes["runs.cancel"].path(runId)
const read = agentMessageRoutes["runs.events"].path(runId)

function transport(t: TestContext, reply: (index: number) => Response | Promise<Response>) {
  const calls: { url: string; method?: string; body: RequestInit["body"]; signal: RequestInit["signal"] }[] = []
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method, body: init.body, signal: init.signal })
    return reply(calls.length - 1)
  })
  return calls
}

function composer() {
  const projection = buildCodevalancheAgentStudioProjection({ state: target })
  const registry = createStudioActiveRunRegistry()
  const controller = new AbortController()
  assert.equal(registry.register(context, { kind: "exclusive", controller }), true)
  assert.equal(registry.setServerRunId(context.conversationKey, runId), true)
  const effects: string[] = []
  const errors: unknown[] = []
  const { handleStopAgentRun } = createAgentChatStopRunActions({
    captureGoalScope: () => scope, isGoalScopeCurrent: candidate => candidate === scope,
    getActiveRunContext: () => context, activeConversationKey: context.conversationKey,
    input: { setError: error => { if (error) errors.push(error) } },
    activeStudioRunRegistry: registry, runningWorkReceipt: { runId, epoch: "visible", seq: 4 },
    desktopAgentProjection: projection, readDesktopAgentProjection: () => projection,
    setDesktopAgentProjection: () => effects.push("projection"),
    dispatchChatActionForConversation: (_, action) => effects.push(action.type),
    router: { refresh: () => effects.push("refresh") },
    admissionCancelLatchRef: { current: createAgentChatAdmissionCancelLatch() },
  })
  return { press: handleStopAgentRun, registry, controller, effects, errors }
}

async function task() {
  const projection = buildCodevalancheAgentStudioProjection({ state: target })
  const errors: unknown[] = []
  const displayed: string[] = []
  let idle = 0
  const outcome = await cancelCodevalancheDesktopAgentRun({
    projection, conversationKey: context.conversationKey,
    isAuthorityCurrent: () => true, readRunningElapsedMs: () => 1,
    cancelRun: current => cancelCodevalancheAgentStudioRun({ projection: current, reason: "user" }),
    setDesktopAgentProjection: current => { displayed.push(String(current.runId)) },
    refreshRunHistory() {},
    setError: error => { if (error) errors.push(error) },
    dispatchChatActionForConversation: (_, action) => {
      if (action.type === "chat/setRunning" && !action.isRunning) idle++
    },
  })
  return { outcome, idle, errors, displayed }
}

const refusals = [
  ["HTTP failure carrying a terminal body", receipt, 503],
  ["explicit refusal", { ok: false, requestId: "reply", runId, error: "stop_target_started_after_press" }, 200],
  ["foreign state", { ...receipt, state: { ...cancelled, runId: "run_other" } }, 200],
  ["contradictory queue receipt", { ...receipt, queuePause: { ...queuePause, attempted: false } }, 200],
  ["invalid success flag", { ...receipt, ok: "true" }, 200],
] as const

for (const [label, body, status] of refusals) {
  test("Stop preserves the running chat, task and load notice on " + label, async t => {
    const calls = transport(t, () => Response.json(body, { status }))
    const chat = composer()
    await chat.press()
    assert.equal(chat.controller.signal.aborted, false)
    assert.deepEqual(chat.effects, [])
    assert.equal(chat.errors.length, 1)
    const result = await task()
    assert.equal(result.outcome.status, "failed")
    assert.equal(result.idle, 0)
    assert.equal(result.errors.length, 1)
    assert.equal(await forceStopCodevalancheHostLoadRun(runId), "failed")
    assert.deepEqual(calls.map(c => [c.method, c.url]), Array(3).fill(["POST", post]))
  })
}

test("a task acknowledgement waits for the run's events before releasing the composer", async t => {
  const started = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<Response>()
  const calls = transport(t, index => {
    if (!index) return Response.json(ack)
    started.resolve()
    return answer.promise
  })
  const pending = task()
  await Promise.race([started.promise, pending.then(() => assert.fail("task settled before the events read"))])
  assert.deepEqual(calls.map(c => [c.method, c.url]), [["POST", post], ["GET", read]])
  answer.resolve(Response.json(events))
  const result = await pending
  assert.deepEqual(result.outcome, { status: "confirmed" })
  assert.equal(result.idle, 1)
  assert.deepEqual(result.displayed, [runId])
  assert.deepEqual(result.errors, [])
  assert.equal(calls.length, 2)
})

test("Force stop separates an acknowledgement, a retained answer and a confirmed cancellation", async t => {
  const replies = [ack, { ...ack, answerKept: true, state: { ...target, status: "finished" } }, receipt]
  const calls = transport(t, index => Response.json(replies[index]))
  for (const expected of ["stopping", "stopping", "stopped"]) {
    assert.equal(await forceStopCodevalancheHostLoadRun(runId), expected)
  }
  assert.deepEqual(calls.map(c => [c.method, c.url]), Array(3).fill(["POST", post]))
})

test("a composer retry preserves the press, cursor and request id and gets a fresh signal", async t => {
  const calls = transport(t, index => {
    if (!index) throw new DOMException("Expired", "TimeoutError")
    return Response.json(receipt)
  })
  const chat = composer()
  await chat.press()
  assert.deepEqual(calls.map(c => [c.method, c.url]), [["POST", post], ["POST", post]])
  const [first, retry] = calls
  assert.ok(first?.signal && retry?.signal)
  assert.notEqual(first.signal, retry.signal)
  assert.equal(retry.body, first.body)
  const body = JSON.parse(String(first.body))
  assert.ok(body.id)
  assert.ok(Number.isFinite(Date.parse(body.pressedAt)))
  assert.equal(body.viewEpoch, "visible")
  assert.equal(body.viewSeq, 4)
  assert.equal(chat.controller.signal.aborted, true)
  assert.deepEqual(chat.effects, ["chat/setRunning", "refresh"])
  assert.deepEqual(chat.errors, [])
})

const expired = () => new DOMException("Expired", "TimeoutError")

function expireBothAttempts(t: TestContext, result: () => Response) {
  const deadlines: number[] = []
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    deadlines.push(ms)
    return timeout(ms)
  })
  const calls = transport(t, index => {
    if (index < 2) throw expired()
    return result()
  })
  return () => {
    const policy = operationContracts["runs.cancel"].policy
    assert.deepEqual(deadlines, [policy.deadlines.clientAttempt.value, policy.deadlines.clientAttempt.value])
    assert.deepEqual(calls.map(c => [c.method, c.url]), [["POST", post], ["POST", post], ["GET", read]])
    const [first, retry, lookup] = calls
    assert.ok(first?.signal && retry?.signal && lookup?.signal)
    assert.notEqual(first.signal, retry.signal)
    assert.equal(first.body, retry.body)
    assert.ok(JSON.parse(String(first.body)).id)
    assert.equal(lookup.body, undefined)
  }
}

const unresolved = [
  ["HTTP failure", () => Response.json(events, { status: 503 })],
  ["unavailable", () => { throw new TypeError("Unavailable") }],
  ["read timeout", () => { throw expired() }],
  ["engine refusal", () => Response.json({ ...events, ok: false })],
  ["non-boolean success", () => Response.json({ ...events, ok: "true" })],
  ["conflicting error", () => Response.json({ ...events, error: "read_failed" })],
  ["wrong envelope", () => Response.json({ ...events, runId: "other" })],
  ["wrong state", () => Response.json({ ...events, state: { ...cancelled, runId: "other" } })],
  ["wrong event", () => Response.json({ ...events, events: [{ runId: "other" }] })],
  ["missing state", () => Response.json({ ok: true, runId })],
  ["still running", () => Response.json({ ...events, state: target })],
  ["unknown lifecycle", () => Response.json({ ...events, state: { ...target, status: "new_status" } })],
] as const

for (const [label, result] of unresolved) {
  test("Force stop remains unconfirmed after the bounded result read: " + label, async t => {
    const check = expireBothAttempts(t, result)
    assert.equal(await forceStopCodevalancheHostLoadRun(runId), "unconfirmed")
    check()
  })
  test("Cancel task remains pending after the bounded result read: " + label, async t => {
    const check = expireBothAttempts(t, result)
    const observed = await task()
    assert.equal(observed.outcome.status, "pending")
    assert.equal(observed.idle, 0)
    assert.deepEqual(observed.displayed, [])
    assert.deepEqual(observed.errors, [{ key: "studio.core.agentBackgroundWorkStoppedUnconfirmed" }])
    check()
  })
}

for (const state of [cancelled, requested]) {
  const confirmed = state.status === "cancelled"
  const result = () => Response.json({ ...events, state })
  test("Force stop follows the addressed run after timeout: " + state.status, async t => {
    const check = expireBothAttempts(t, result)
    assert.equal(await forceStopCodevalancheHostLoadRun(runId), confirmed ? "stopped" : "stopping")
    check()
  })
  test("the composer follows the addressed run after timeout: " + state.status, async t => {
    const check = expireBothAttempts(t, result)
    const chat = composer()
    await chat.press()
    assert.equal(chat.controller.signal.aborted, confirmed)
    assert.deepEqual(chat.effects, confirmed ? ["chat/setRunning", "refresh"] : [])
    assert.deepEqual(chat.errors, [])
    check()
  })
  test("Cancel task follows the addressed run after timeout: " + state.status, async t => {
    const check = expireBothAttempts(t, result)
    const observed = await task()
    assert.equal(observed.outcome.status, confirmed ? "confirmed" : "pending")
    assert.equal(observed.idle, confirmed ? 1 : 0)
    assert.deepEqual(observed.displayed, [runId])
    assert.deepEqual(observed.errors, [])
    check()
  })
}

test("a failed follow-up cannot turn a task acknowledgement into confirmation", async t => {
  const calls = transport(t, index => index === 0 ? Response.json(ack) : Response.json(events, { status: 503 }))
  const observed = await task()
  assert.equal(observed.outcome.status, "pending")
  assert.equal(observed.idle, 0)
  assert.deepEqual(calls.map(c => [c.method, c.url]), [["POST", post], ["GET", read]])
})

test("a retained answer is not a confirmed task cancellation", async t => {
  const state = { ...target, status: "finished" }
  const calls = transport(t, index => Response.json(index ? { ...events, state } : { ...ack, answerKept: true, state }))
  const observed = await task()
  assert.equal(observed.outcome.status, "pending")
  assert.equal(observed.idle, 0)
  assert.deepEqual(calls.map(c => [c.method, c.url]), [["POST", post], ["GET", read]])
})

test("a terminal refusal cannot make Force stop claim the run was stopped", async t => {
  const replies = [runId, "another_run"]
  const calls = transport(t, index => Response.json({
    ok: false, requestId: "reply", runId, error: "run_terminal:" + replies[index] + ":run.finished",
  }))
  assert.equal(await forceStopCodevalancheHostLoadRun(runId), "ended")
  assert.equal(await forceStopCodevalancheHostLoadRun(runId), "failed")
  assert.deepEqual(calls.map(c => [c.method, c.url]), [["POST", post], ["POST", post]])
})

test("the single delayed read cannot retire a successor or allow a duplicate Stop", async t => {
  const started = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<Response>()
  const calls = transport(t, index => {
    if (index < 2) throw expired()
    started.resolve()
    return answer.promise
  })
  const chat = composer()
  const pending = chat.press()
  await Promise.race([started.promise, pending.then(() => assert.fail("missing events read"))])
  const joined = chat.press()
  const successor = new AbortController()
  assert.equal(chat.registry.unregister(context, chat.controller), true)
  assert.equal(chat.registry.register(context, { kind: "exclusive", controller: successor }), true)
  assert.equal(chat.registry.setServerRunId(context.conversationKey, "run_other"), true)
  answer.resolve(Response.json(events))
  await Promise.all([pending, joined])
  assert.deepEqual(calls.map(c => [c.method, c.url]), [["POST", post], ["POST", post], ["GET", read]])
  assert.equal(successor.signal.aborted, false)
  assert.equal(chat.registry.getServerRunId(context.conversationKey), "run_other")
  assert.deepEqual(chat.effects, [])
  assert.deepEqual(chat.errors, [])
})
