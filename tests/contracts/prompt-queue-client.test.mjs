import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import {
  createAgentChatQueueSnapshotPublisher, fetchQueueSnapshot, submitQueueIntent,
  readAgentChatQueueEnqueueAfterLostResponse,
} from "../../app/studio/_components/containers/agentChatQueueAuthorityClient.ts"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS } from "../../lib/client-runtime/codevalancheRouteRequest.ts"

const scope = { workspaceId: "ws one", conversationId: "conversation" }
const row = { rowId: "pqr_1", revision: 1, snapshotSha256: "hash", actor: "actor", createdAt: "now",
  updatedAt: "now", idempotencyKey: "key", payload: { id: "p", body: "text", createdAt: "now", modelId: "fixture", attachments: [] } }
const expected = { queueGeneration: "pqg_a", sequence: 1 }
const legacy = { ...scope, ...expected, rows: [row], claims: [] }
const snapshot = { ...legacy, migration: null, capabilities: { liveInterjection: false } }
const empty = { ...snapshot, rows: [], sequence: 2 }
const answer = (value, status = 200) => async () => Response.json(value, { status })
const receive = value => fetchQueueSnapshot({ ...scope, fetchImpl: answer(value) })
const receiptKey = "pqi_enqueue_deadbeef1"
const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")

test("a legacy queue can be read without inventing a missing message list", async () => {
  const prior = await receive({ ok: true, snapshot: legacy })
  assert.deepEqual(prior, snapshot)
  const publisher = createAgentChatQueueSnapshotPublisher()
  publisher.publish(prior)
  for (const invalid of [{ ok: false, snapshot: empty }, { ok: true, error: "failed", snapshot: empty },
    { ok: true, snapshot: {} }, ...[{ workspaceId: "other" }, { conversationId: "elsewhere" }, { sequence: -1 }, { sequence: 0.3 },
      { queueGeneration: "" }, { rows: undefined }, { claims: null }, { claims: undefined }, { rows: [{}] },
      { steering: [row] }, { capabilities: null }, { dispatchPaused: "yes" }].map(change => ({ ok: true, snapshot: { ...empty, ...change } }))]) {
    const data = await receive(invalid)
    if (data) publisher.publish(data)
    assert.equal(data, null)
    assert.equal(publisher.publishedSnapshot(), prior)
    assert.deepEqual(publisher.publishedSnapshot().rows, [row])
  }
  assert.equal(await fetchQueueSnapshot({ ...scope, fetchImpl: async () => new Response("{") }), null)
  publisher.publish(await receive({ ok: true, snapshot: empty }))
  assert.deepEqual(publisher.publishedSnapshot().rows, [])
})

test("a receipt is checked against its queue or an observed draft transfer", async () => {
  const attempt = { ...scope, observedGeneration: "pqg_a", enqueueReceiptKey: receiptKey, draftId: "p" }
  const receive = (snapshot, enqueueReceipt, params = {}) => readAgentChatQueueEnqueueAfterLostResponse({
    ...attempt, ...params, fetchImpl: answer({ ok: true, snapshot, enqueueReceipt }),
  })
  assert.equal((await receive(legacy, null)).admitted, true)
  assert.equal((await receive(empty, null)).admitted, false)
  assert.equal((await receive(empty, { sequence: 1 })).admitted, true)
  for (const bad of [{ sequence: 0 }, { sequence: "1" }, { sequence: 1.5 }, { sequence: 3 }, {}, []]) {
    assert.deepEqual(await receive(empty, bad), { snapshot: null, admitted: false })
  }
  const draft = { conversationId: "draft-new" }
  const transfer = { sourceGeneration: "pqg_a", destinationConversationId: "cwc_idem_" + "a".repeat(48) }
  const moved = { ...empty, ...draft, queueGeneration: "pqg_b", draftTransfer: transfer }
  assert.equal((await receive(moved, { sequence: 4 }, draft)).admitted, true)
  assert.equal((await receive(moved, { sequence: 4 }, { ...draft, observedGeneration: "pqg_b" })).admitted, false)
  assert.equal((await receive({ ...empty, draftTransfer: transfer }, { sequence: 4 })).admitted, false)
  assert.equal((await receive({ ...empty, conversationId: "other" }, { sequence: 1 })).admitted, false)
})

test("queue query boundaries are checked before transport and the existing URL encoder is preserved", async () => {
  const calls = []
  const fetchImpl = async (target, init) => {
    calls.push({ url: new URL(target, "https://queue.invalid"), init })
    return Response.json({ ok: true, snapshot: empty })
  }
  for (const invalid of [{ observedGeneration: "pqg_" }, { observedGeneration: "pqg_" + "f".repeat(93) },
    { enqueueReceiptKey: "pqi_enqueue_12345678" }, { enqueueReceiptKey: "pqi_enqueue_" + "0".repeat(17) },
    { conversationId: "draft-new", enqueueReceiptKey: receiptKey }]) {
    await readAgentChatQueueEnqueueAfterLostResponse({ ...scope, ...invalid, draftId: "d", fetchImpl })
  }
  assert.equal(calls.length, 0)
  for (const size of [1, 92]) await fetchQueueSnapshot({ ...scope, observedGeneration: "pqg_" + "a".repeat(size), fetchImpl })
  for (const size of [9, 16]) await readAgentChatQueueEnqueueAfterLostResponse({ ...scope, observedGeneration: "pqg_0",
    enqueueReceiptKey: "pqi_enqueue_" + "1".repeat(size), draftId: "d", fetchImpl })
  assert.equal(calls.length, 4)
  for (const { url, init } of calls) {
    assert.ok(url.pathname.includes("/ws%20one/"))
    assert.equal(url.searchParams.get("conversationId"), scope.conversationId)
    assert.equal(init.cache, "no-store")
  }
  const { promptQueuePolicy } = await import("../../lib/agent/codevalanchePromptQueueClient.generated.ts")
  for (const policy of Object.values(promptQueuePolicy)) assert.equal(policy.deadlines.clientAttempt.value, CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)
})

test("queue edits reject invalid identities, counts and oversized rows before a write", async () => {
  let calls = 0
  const send = (intent, fields = {}) => submitQueueIntent({ ...scope, expected, intent, idempotencyKey: "key",
    fetchImpl: async () => { calls++; return Response.json({ ok: true, snapshot }) }, ...fields })
  for (const intent of [{ kind: "future" }, { kind: "pause", rowId: "pqr_1" }, { kind: "move", rowId: "pqr_1", targetIndex: -1 },
    { kind: "enqueue", priority: "future", payload: {} }, { kind: "import_legacy", rows: Array(21).fill({}) },
    { kind: "save_edit", rowId: "pqr_1", expectedRowRevision: 1, payload: "x".repeat(80001) },
    { kind: "remove", rowId: "😀".repeat(97) }]) assert.equal((await send(intent)).ok, false)
  for (const fields of [{ idempotencyKey: "😀".repeat(201) }, { expected: { ...expected, sequence: Number.MAX_SAFE_INTEGER + 1 } }]) {
    assert.equal((await send({ kind: "pause" }, fields)).ok, false)
  }
  assert.equal(calls, 0)
  assert.equal((await send({ kind: "remove", rowId: "😀".repeat(96) }, { idempotencyKey: "😀".repeat(200) })).ok, true)
  assert.equal((await send({ kind: "save_edit", rowId: "pqr_1", expectedRowRevision: 1, payload: "😀".repeat(80000) })).ok, true)
  assert.equal(calls, 2)
})

test("the Studio sends all twenty intent kinds with only their own envelope fields", async () => {
  const identity = { rowId: "pqr_1", claimantId: "claimant", claimId: "claim" }
  const editing = { rowId: "pqr_1", expectedRowRevision: 1 }
  const bound = { ...identity, serverRunId: "run" }
  const run = { serverRunId: "run", serverRunKind: "desktop_agent" }
  const envelopes = {
    pause: {}, clear: {}, resume: { onlyIfPausedFor: "previous_failed" },
    enqueue: { priority: "front", payload: row.payload }, edit: { ...editing, payload: row.payload },
    begin_edit: editing, save_edit: { ...editing, payload: "text" }, cancel_edit: editing, remove: { rowId: row.rowId },
    promote: { rowId: row.rowId }, retry: { rowId: row.rowId }, move: { rowId: row.rowId, targetIndex: 0 },
    claim: identity, renew_claim: identity, start_claim: { ...identity, ...run }, release_claim: identity, complete_claim: bound,
    rebind_claim: { ...bound, pausedRunId: "paused", previousServerRunId: "previous", resumeAttemptId: "resume", serverRunKind: "agent_loop" },
    cancel_conversation: run, import_legacy: { rows: [row.payload] },
  }
  const { promptQueuePolicy } = await import("../../lib/agent/codevalanchePromptQueueClient.generated.ts")
  assert.deepEqual(Object.keys(envelopes).sort(), Object.keys(promptQueuePolicy.intent.fields).sort())
  for (const [kind, fields] of Object.entries(envelopes)) {
    const intent = { kind, ...fields }
    const writes = []
    const result = await submitQueueIntent({ ...scope, expected, intent, idempotencyKey: "key", fetchImpl: async (target, init) => {
      writes.push({ method: init.method, body: JSON.parse(init.body) })
      return Response.json({ ok: true, snapshot })
    } })
    assert.equal(result.ok, true, kind)
    assert.deepEqual(writes, [{ method: "POST", body: { ...intent, conversationId: scope.conversationId,
      expectedGeneration: expected.queueGeneration, expectedSequence: expected.sequence, idempotencyKey: "key" } }])
  }
})

test("an invalid write reply never publishes an empty list or claims success", async () => {
  for (const bad of [{ ...empty, conversationId: "elsewhere" }, { ...empty, claims: [row] }, { ...empty, rows: undefined }]) {
    const result = await submitQueueIntent({ ...scope, expected, idempotencyKey: receiptKey,
      intent: { kind: "enqueue", priority: "back", payload: row.payload }, fetchImpl: answer({ ok: true, snapshot: bad }) })
    assert.deepEqual(result, { ok: false, snapshot: null, reason: "queue_intent_failed", definite: false })
  }
  let calls = 0
  const conflict = await submitQueueIntent({ ...scope, expected, idempotencyKey: "key", intent: { kind: "pause" },
    fetchImpl: async () => ++calls === 1 ? Response.json({ ok: false, reason: "stale_sequence" }, { status: 409 }) :
      Response.json({ ok: true, snapshot: legacy }) })
  assert.deepEqual(conflict, { ok: false, snapshot, reason: "stale_sequence", definite: true })
  assert.equal(calls, 2)
})

test("both prompt queue projections detect changes in their declarations", async t => {
  const { promptQueueOperations, renderPromptQueueClient } = await import("../../scripts/contracts/render-prompt-queue.mjs")
  const { planMutations, mutateDeclaration } = await import("../../scripts/contracts/agent-action-mutation-plan.mjs")
  const ops = promptQueueOperations(read)
  const client = read("lib/agent/codevalanchePromptQueueClient.generated.ts")
  const wire = JSON.parse(read("desktop/native/rust/codevalanche-agent-runtime/src/http/message_contract.json")).operations
  for (const operation of Object.keys(ops)) {
    const projection = op => {
      const { policy, ...publicWire } = op
      return { client: renderPromptQueueClient({ ...ops, [operation]: op }), wire: publicWire }
    }
    const expected = { client, wire: wire[operation] }
    assert.deepEqual(projection(ops[operation]), expected)
    const cases = planMutations(operation, ops[operation])
    const refused = []
    for (const item of cases) {
      let candidate
      const changed = mutateDeclaration(ops[operation], item)
      try { candidate = projection(changed) } catch (error) {
        assert.match(error.message, /^Unsupported prompt queue declaration$/u, item.id)
        refused.push(item.id)
        continue
      }
      assert.notDeepEqual(candidate, expected, item.id)
    }
    assert.deepEqual(projection(promptQueueOperations(read)[operation]), expected)
    t.diagnostic(JSON.stringify({ operation, total: cases.length, refused, changed: cases.filter(c => !refused.includes(c.id)).map(c => c.id) }))
  }
})
