import assert from "node:assert/strict"
import test from "node:test"
import { stopAgentChatDesktopRun } from "../../app/studio/_components/containers/agentChatRunReceipts.ts"
import { prepareCodevalancheAgentRunCancel, requestCodevalancheAgentRunCancel } from "../../lib/agent/codevalancheAgentProtocolClient.ts"

const runId = "run_A"
const command = { runId, requestId: "press-A" }
const state = { runId, status: "cancelled" }
const queuePause = { attempted: true, paused: true, error: null }
const terminal = { ...command, ok: true, state, stoppedRunId: runId, queuePause }

const valid = [
  ["native", terminal, true, false],
  ["retry with another request ID", { ...terminal, requestId: "reply-A" }, true, false],
  ["legacy without IDs", { ok: true, state: { status: "cancelled" } }, true, false],
  ["legacy named target", { ok: true, stoppedRunId: runId, state: { status: "cancelled" } }, true, false],
  ["safe boundary", { ...terminal, state: { runId, status: "cancel_requested" } }, false, true],
  ["kept answer", { ...terminal, answerKept: true, state: { runId, status: "finished" } }, false, true],
  ["queue not attempted", { ...terminal, queuePause: { attempted: false, paused: false, error: null } }, true, false],
  ["separate queue failure", { ...terminal, queuePause: { attempted: true, paused: false, error: "pause_failed" } }, true, false],
  ["explicit refusal", { ...command, ok: false, error: "stop_target_started_after_press" }, false, false],
  ["already ended", { ...command, ok: false, error: "run_terminal:run_A:run.finished" }, false, false],
] as const

const invalid: Record<string, unknown> = {
  "JSON null": null,
  "string false": { ...terminal, ok: "false" },
  "number true": { ...terminal, ok: 1 },
  "same press but another run": { ...terminal, runId: "run_B" },
  "same press but another terminal run": { ...terminal, stoppedRunId: "run_B" },
  "same press but another state": { ...terminal, state: { ...state, runId: "run_B" } },
  "foreign pending state": { ...terminal, state: { runId: "run_B", status: "cancel_requested" } },
  "bad request ID": { ...terminal, requestId: 3 },
  "bad kept flag": { ...terminal, answerKept: "false" },
  "bad pause": { ...terminal, queuePause: { attempted: 1, paused: "false", error: [] } },
  "contradictory pause": { ...terminal, queuePause: { ...queuePause, attempted: false } },
  "invalid state": { ...terminal, state: ["cancelled"] },
  "success with failure": { ...terminal, error: "run_terminal:run_A:run.failed" },
}

async function receive(body: unknown, status = 200) {
  let posts = 0
  const result = await requestCodevalancheAgentRunCancel(command, async (url, init) => {
    posts++
    assert.ok(url.endsWith("/run_A/cancel"))
    assert.equal(init?.method, "POST")
    assert.equal(JSON.parse(init?.body ?? "{}").id, command.requestId)
    return Response.json(body, { status })
  })
  assert.equal(posts, 1)
  return result
}

async function decide(body: unknown) {
  const disposed: string[] = []
  const result = await stopAgentChatDesktopRun({
    runId, response: Promise.resolve(body as never),
    disposeQueue: async id => { disposed.push(id) },
  })
  return { stopped: result.stopped, pending: !!result.pending, disposed }
}

for (const [name, body, stopped, pending] of valid) {
  test("Stop preserves " + name, async () => {
    const received = await receive(body)
    assert.deepEqual(received, body)
    assert.deepEqual(await decide(received), { stopped, pending, disposed: stopped ? [runId] : [] })
  })
}

for (const [name, body] of Object.entries(invalid)) {
  test("Stop rejects " + name, async () => {
    const rejected = { stopped: false, pending: false, disposed: [] }
    assert.deepEqual(await decide(body), rejected)
    const received = await receive(body)
    assert.equal(received.ok, false)
    assert.deepEqual(await decide(received), rejected)
  })
}

test("a failed HTTP response cannot acknowledge a terminal Stop", async () => {
  const received = await receive(terminal, 503)
  assert.equal(received.ok, false)
  assert.deepEqual(await decide(received), { stopped: false, pending: false, disposed: [] })
})

test("a delayed response handed over to the reader stays bound to its original run", async () => {
  const started = prepareCodevalancheAgentRunCancel(command)
  const { promise, resolve } = Promise.withResolvers<Response>()
  const pending = requestCodevalancheAgentRunCancel({ started, pending: promise }, async () => {
    assert.fail("a handed-over receipt needs no second request")
  })
  resolve(Response.json(invalid["same press but another state"]))
  const received = await pending
  assert.equal(received.ok, false)
  assert.deepEqual(await decide(received), { stopped: false, pending: false, disposed: [] })
})

test("a contradictory state cannot retire the visible run or trigger a fallback queue request", async t => {
  const { registerRepositoryImportResolution } = await import("../_helpers/sessionTestHelpers.mts")
  registerRepositoryImportResolution()
  const { createStudioActiveRunRegistry } = await import("../../app/studio/_components/containers/useStudioRunController.ts")
  const { createAgentChatAdmissionCancelLatch, createAgentChatStopRunActions } = await import("../../app/studio/_components/containers/agentChatStopRunActions.ts")
  const { createEmptyCodevalancheChatKernelState: createEmptyCodevalancheAgentRunState } = await import("../../lib/agent/codevalancheAgentRunStateHelpers.ts")
  const { buildCodevalancheAgentStudioProjection } = await import("../../lib/agent/codevalancheAgentStudioProjection.ts")
  const context = { workspaceId: "ws", conversationId: "A", conversationKey: "ws:A", selectedPath: null, projectContext: null }
  const scope = { workspaceId: "ws", conversationId: "A", visitGeneration: 1 }
  const registry = createStudioActiveRunRegistry()
  const controller = new AbortController()
  assert.equal(registry.register(context, { kind: "exclusive", controller }), true)
  assert.equal(registry.setServerRunId(context.conversationKey, runId), true)
  const projection = buildCodevalancheAgentStudioProjection({
    state: { ...createEmptyCodevalancheAgentRunState(), runId, status: "running" },
  })
  const requests: string[] = []
  t.mock.method(globalThis, "fetch", async (url: string) => {
    requests.push(url)
    return Response.json(invalid["same press but another state"])
  })
  const effects: string[] = []
  const errors: unknown[] = []
  const owner = createAgentChatStopRunActions({
    captureGoalScope: () => scope, isGoalScopeCurrent: candidate => candidate === scope,
    getActiveRunContext: () => context, input: { setError(message) { if (message) errors.push(message) } },
    activeStudioRunRegistry: registry, activeConversationKey: context.conversationKey,
    desktopAgentProjection: projection, readDesktopAgentProjection: () => projection,
    setDesktopAgentProjection: () => effects.push("projection"),
    dispatchChatActionForConversation: () => effects.push("dispatch"),
    router: { refresh: () => effects.push("refresh") },
    admissionCancelLatchRef: { current: createAgentChatAdmissionCancelLatch() },
  })
  await owner.handleStopAgentRun(undefined, { ...command, pressedAtMs: 1_800_000_000_000 })
  assert.equal(requests.length, 1)
  assert.ok(requests[0]?.endsWith("/run_A/cancel"))
  assert.equal(controller.signal.aborted, false)
  assert.equal(registry.getServerRunId(context.conversationKey), runId)
  assert.deepEqual(effects, [])
  assert.equal(errors.length, 1)
})
