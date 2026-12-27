import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { promptQueueOperations, renderPromptQueueClient } from "../../scripts/contracts/render-prompt-queue.mjs"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { useAgentChatQueueAuthority } from "../../app/studio/_components/containers/agentChatQueueAuthorityHook.ts"
import { AgentChatQueueOutcomeUnknownError } from "../../app/studio/_components/containers/agentChatQueueClientModel.ts"

const scope = { workspaceId: "ws one", conversationId: "chat_A" }
const draft = { id: "p_new", body: "next", createdAt: "now", conversationId: "chat_A", modelId: "fixture", attachments: [] }
const row = { rowId: "pqr_1", revision: 1, snapshotSha256: "hash", actor: "actor", createdAt: "now",
  updatedAt: "now", idempotencyKey: "key", payload: { ...draft, id: "p_old", body: "first" } }
const prior = { ...scope, queueGeneration: "pqg_a", sequence: 1, rows: [row], claims: [] }
const next = { ...prior, sequence: 2, rows: [] }
const reply = (snapshot, extra = {}, status = 200) => Response.json({ ok: true, snapshot, ...extra }, { status })
const broken = () => new Response(new ReadableStream({ start(c) { c.error(new DOMException("late", "TimeoutError")) } }))

// Keep the real route encoder, deadline, readers, publisher and view callbacks.
function screen(t, initial = prior) {
  const calls = [], shown = [], notices = []
  const pending = [reply(initial)]
  t.mock.method(globalThis, "fetch", async (target, init) => {
    const url = new URL(target, "https://queue.invalid")
    calls.push({ path: url.pathname, method: init.method, query: Object.fromEntries(url.searchParams),
      body: init.body ? JSON.parse(init.body) : undefined, timed: init.signal instanceof AbortSignal })
    const response = pending.shift()
    if (!response) throw Error("Unexpected queue call")
    if (response instanceof Error) throw response
    return response
  })
  let view
  function Chat() {
    view = useAgentChatQueueAuthority({ workspaceId: initial.workspaceId, conversationId: initial.conversationId,
      applySnapshot: value => shown.push(value), onRefused: reason => notices.push(reason) })
    return null
  }
  renderToStaticMarkup(createElement(Chat))
  t.after(() => {
    assert.equal(pending.length, 0)
    for (const call of calls) {
      assert.equal(call.path, "/api/codevalanche/workspaces/ws%20one/prompt-queue")
      assert.ok(call.timed)
    }
  })
  return { view, calls, shown, notices, pending }
}

test("queue screen preserves the last rows and their edit identity on invalid or interrupted reads", async t => {
  const { view, pending, shown, calls } = screen(t)
  await view.refresh()
  assert.deepEqual(shown[0].rows, [row])
  assert.deepEqual(shown[0].capabilities, { liveInterjection: false })
  for (const bad of [reply(next, {}, 202), reply(next, {}, 206), reply(next, { reason: "refused" }),
    reply(next, { errorInfo: {} }), reply(next, { code: "refused" }), reply(next, { errorCode: "denied" }), reply(next, { error: "failed" }),
    reply(next, { disposition: { kind: "conversation_cancelled" } }),
    reply({ ...next, workspaceId: "other" }), reply({ ...next, conversationId: "elsewhere" }),
    reply({ ...next, rows: [row, {}] }), reply(next, { enqueueReceipt: { sequence: 1 } }),
    Response.json({ ok: false, error: "invalid_queue_generation" }, { status: 400 }),
    new Response("{"), broken(), new DOMException("interrupted", "AbortError")]) {
    pending.push(bad)
    await view.refresh()
    assert.equal(shown.length, 1)
    assert.deepEqual(view.captureExpectation(), { queueGeneration: "pqg_a", sequence: 1 })
    assert.deepEqual(calls.at(-1).query, { conversationId: "chat_A", observedGeneration: "pqg_a" })
  }
  pending.push(reply({ ...next, rows: [{ ...row, revision: 2 }] }, { future: true }))
  assert.equal(await view.moveByPromptId(row.payload.id, 0), true)
  const write = calls.at(-1)
  assert.equal(write.method, "POST")
  assert.equal(write.body.kind, "move")
  assert.equal(write.body.rowId, row.rowId)
  assert.equal(write.body.expectedSequence, 1)
  assert.equal(write.body.expectedGeneration, prior.queueGeneration)
  assert.equal(write.body.conversationId, scope.conversationId)
  assert.equal(shown.at(-1).rows[0].revision, 2)
})

test("queue screen only acknowledges an ambiguous enqueue from its scoped receipt", async t => {
  const { view, pending, shown, calls, notices } = screen(t)
  await view.refresh()
  for (const bad of [reply(next, {}, 201), reply(next, {}, 202), reply(next, {}, 206),
    reply(next, { errorInfo: {} }), reply(next, { code: "conflict" }), reply(next, { errorCode: "denied" }), reply(next, { reason: "pending" }),
    reply(next, { disposition: { kind: "conversation_cancelled", serverRunId: "other", removedRowIds: [] } }),
    reply({ ...next, conversationId: "elsewhere" }), reply({ ...next, workspaceId: "other" }),
    reply(next, { enqueueReceipt: { sequence: 1 } }), reply({ ...next, draftTransfer: { sourceGeneration: "pqg_a", destinationConversationId: "other" } }),
    Response.json({ ok: false, reason: "idempotency_conflict" }),
    Response.json({ ok: false, reason: "idempotency_conflict" }, { status: 503 }),
    Response.json({ ok: false, reason: "stale_sequence", error: "ambiguous" }, { status: 409 }),
    new Response("{"), broken(), new DOMException("interrupted", "AbortError")]) {
    const at = calls.length
    pending.push(bad, reply(prior, { enqueueReceipt: null }))
    await assert.rejects(view.enqueue(draft, "back", { repeated: true }), error =>
      error instanceof AgentChatQueueOutcomeUnknownError && error.draftId === draft.id)
    assert.deepEqual(calls.slice(at).map(call => call.method), ["POST", "GET"])
    const [post, proof] = calls.slice(at)
    assert.equal(post.body.payload.body, draft.body)
    assert.match(post.body.idempotencyKey, /^pqi_enqueue_[a-f0-9]{9,16}$/u)
    assert.deepEqual(proof.query, { conversationId: scope.conversationId,
      observedGeneration: post.body.expectedGeneration, enqueueReceiptKey: post.body.idempotencyKey })
    assert.ok(shown.length > 0)
    for (const published of shown) assert.deepEqual(published.rows, [row])
    assert.deepEqual(notices, [])
  }
  pending.push(broken(), reply(next, { enqueueReceipt: { sequence: 2 } }))
  assert.equal(await view.enqueue(draft, "back"), true)
  assert.equal(shown.at(-1).sequence, 2)
  assert.deepEqual(calls.slice(-2).map(call => call.method), ["POST", "GET"])
})

test("queue screen propagates a refusal and retries only a confirmed stale expectation with the same key", async t => {
  const { view, pending, calls, shown, notices } = screen(t)
  pending.push(Response.json({ ok: false, reason: "invalid_payload" }, { status: 422 }), reply(prior))
  assert.equal(await view.enqueue(draft, "back"), false)
  assert.deepEqual(notices, ["invalid_payload"])
  assert.deepEqual(calls.map(call => call.method), ["GET", "POST", "GET"])
  pending.push(Response.json({ ok: false, reason: "stale_sequence" }, { status: 409 }), reply(next),
    reply({ ...next, sequence: 3, rows: [{ ...row, rowId: "pqr_2", payload: draft }] }))
  assert.equal(await view.enqueue(draft, "back"), true)
  const [first, , retry] = calls.slice(3)
  assert.deepEqual(calls.slice(3).map(call => call.method), ["POST", "GET", "POST"])
  assert.equal(first.body.expectedSequence, 1)
  assert.deepEqual(retry.body, { ...first.body, expectedSequence: 2 })
  assert.deepEqual(notices, ["invalid_payload"])
  assert.equal(shown.at(-1).rows[0].payload.id, draft.id)
})

test("queue screen cannot use a receipt belonging to an unobserved draft generation", async t => {
  const initial = { ...prior, conversationId: "draft-new", rows: [] }
  const { view, pending, calls } = screen(t, initial)
  pending.push(broken(), reply({ ...initial, queueGeneration: "pqg_b", sequence: 4 }, { enqueueReceipt: { sequence: 2 } }))
  await assert.rejects(view.enqueue({ ...draft, conversationId: "draft-new" }, "back"), AgentChatQueueOutcomeUnknownError)
  assert.deepEqual(calls.map(call => call.method), ["GET", "POST", "GET"])
  assert.equal(calls[2].query.observedGeneration, initial.queueGeneration)
  const transfer = { sourceGeneration: initial.queueGeneration, destinationConversationId: "cwc_idem_" + "a".repeat(48) }
  pending.push(broken(), reply({ ...initial, queueGeneration: "pqg_b", sequence: 0, draftTransfer: transfer },
    { enqueueReceipt: { sequence: 2 } }))
  assert.equal(await view.enqueue({ ...draft, conversationId: "draft-new" }, "back"), true)
  assert.deepEqual(calls.slice(-2).map(call => call.method), ["POST", "GET"])
  assert.equal(calls.at(-1).query.observedGeneration, initial.queueGeneration)
})

test("queue screen rejects a detached native GET acknowledgement before generation", () => {
  const read = path => readFileSync(new URL("../../" + path, import.meta.url), "utf8")
  const ops = promptQueueOperations(read)
  assert.equal(ops["promptQueue.read"].policy.values.successStatus, 200)
  ops["promptQueue.read"].policy.values.successStatus = 206
  assert.throws(() => renderPromptQueueClient(ops), /Unsupported prompt queue declaration/u)
})
