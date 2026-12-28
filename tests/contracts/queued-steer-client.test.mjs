import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS } from "../../lib/client-runtime/codevalancheRouteRequest.ts"
import { agentMessageRoutes } from "../../lib/generated/contracts/agent-message/index.ts"
import {
  submitQueuedSteerIntent as submit, STEER_RECONCILE_COOLDOWN_MS, STEER_STALE_RESERVATION_MS,
} from "../../app/studio/_components/containers/agentChatQueueAuthorityClient.ts"

const id = "runs.queuedSteer"
const scope = { workspaceId: "workspace", conversationId: "conversation" }
const input = { ...scope, rowId: "pqr_fixture", runId: "run", promptId: "prompt", deliveryId: "delivery" }
const receipt = { ok: true, status: "delivered", messageId: "desktop-run-steer:run:delivery", reason: null, body: "message", createdAt: null }
const snapshot = { ...scope, queueGeneration: "pqg_1", sequence: 1, rows: [], claims: [], migration: null, capabilities: { liveInterjection: false } }
const reply = (value, status = 200) => submit({ ...input, fetchImpl: async () => Response.json(value, { status }) })
const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")

test("queued steer refuses invalid identities and unknown actions before touching transport", async () => {
  let calls = 0
  const fetchImpl = async () => { calls += 1; return Response.json(receipt) }
  for (const invalid of [{ workspaceId: " " }, { conversationId: "😀".repeat(513) }, { rowId: "pqr_" }, { rowId: "pqr_bad." },
    { rowId: "pqr_" + "x".repeat(509) }, { runId: "run/with space" }, { runId: "a".repeat(201) }, { promptId: undefined, deliveryId: undefined },
    { promptId: "a".repeat(201) }, { deliveryId: "*" }, { runId: "bad!", action: "resend" }, { action: null }, { action: "x".repeat(65) }]) {
    const { result, snapshot } = await submit({ ...input, ...invalid, fetchImpl })
    assert.equal(result.status, "unavailable")
    assert.equal(result.reason, "queued_steer_identity_required")
    assert.equal(snapshot, null)
  }
  assert.equal((await submit({ ...input, action: "future", fetchImpl })).result.reason, "queued_steer_action_unknown")
  assert.equal(calls, 0)
})

test("queued steer counts Unicode scalars, checks tokens in bytes and keeps the four actions distinct", async () => {
  const calls = []
  const fetchImpl = async (path, init) => {
    calls.push({ path, method: init.method, body: JSON.parse(init.body) })
    return Response.json(receipt)
  }
  const boundary = { ...input, workspaceId: "😀".repeat(512), rowId: "pqr_" + "a".repeat(508), runId: "r".repeat(200) }
  await submit({ ...boundary, fetchImpl })
  const simple = { ...scope, rowId: input.rowId, runId: input.runId }
  const others = ["reconcile", "resend", "discard"].map(action => ({ ...simple, action }))
  for (const item of others) await submit({ ...item, fetchImpl })
  assert.deepEqual(calls, [{ ...boundary, action: "steer" }, ...others].map(body => ({ ...agentMessageRoutes[id], body })))
  const { queuedSteerPolicy } = await import("../../lib/agent/codevalancheRunQueuedSteer.ts")
  assert.equal(queuedSteerPolicy.deadlines.clientAttempt.value, CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)
  assert.equal(STEER_RECONCILE_COOLDOWN_MS, 10000)
  assert.equal(STEER_STALE_RESERVATION_MS, 60000)
})

test("a delivery receipt must belong to this steer, including a trimmed default action", async () => {
  for (const action of [undefined, "steer", " steer ", " "]) {
    const invoke = messageId => submit({ ...input, runId: " run ", deliveryId: " delivery ", action,
      fetchImpl: async () => Response.json({ ...receipt, messageId, snapshot }) })
    assert.equal((await invoke(receipt.messageId)).result.status, "delivered")
    for (const messageId of ["desktop-run-steer:other:delivery", "desktop-run-steer:run:other", "x"]) {
      const outcome = await invoke(messageId)
      assert.equal(outcome.result.status, "unavailable")
      assert.equal(outcome.snapshot, null)
    }
  }
  for (const action of ["reconcile", "resend", "discard"]) {
    const result = await submit({ ...input, action, fetchImpl: async () => Response.json({
      ...receipt, messageId: "desktop-run-steer:stored:reservation",
    }) })
    assert.equal(result.result.status, "delivered")
  }
})

test("a contradictory or incomplete queued receipt cannot claim delivery", async () => {
  assert.equal((await reply(receipt)).result.status, "delivered")
  assert.equal((await reply({ ok: true, status: "discarded" })).result.status, "discarded")
  for (const invalid of [{ ok: false }, { ok: "true" }, { messageId: [] }, { messageId: null }, { body: 1 },
    { reason: {} }, { createdAt: true }, { status: "future" }, { error: "refused" }]) {
    const { result } = await reply({ ...receipt, ...invalid })
    assert.equal(result.status, "unavailable")
    assert.equal(result.messageId, null)
  }
  assert.equal((await reply(receipt, 503)).result.status, "unavailable")
  for (const status of ["refused", "uncertain", "needs_decision"]) {
    assert.equal((await reply({ ok: false, status })).result.status, status)
  }
  assert.equal((await reply({ status: "refused", reason: "conflict" }, 409)).result.reason, "conflict")
  assert.equal((await reply({ ok: false, error: "queued_steer_scope_mismatch" }, 409)).result.reason, "queued_steer_scope_mismatch")
  assert.equal((await reply({ ok: false, error: "private-message" }, 500)).result.reason, null)
  let calls = 0
  await assert.rejects(submit({ ...input, fetchImpl: async () => { calls++; throw Error("offline") } }), /offline/)
  assert.equal(calls, 1)
})

test("only a coherent snapshot for the requested queue can be published", async () => {
  const row = { rowId: "pqr_1", revision: 1, snapshotSha256: "hash", actor: "actor", createdAt: "now",
    updatedAt: "now", idempotencyKey: "key", payload: { id: "p", body: "text", createdAt: "now", modelId: "fixture", attachments: [] } }
  const claim = { ...row, delivery: { state: "claimed", claimId: "cl", claimantId: "c", startedAt: null, serverRunId: null, serverRunKind: null } }
  const reservation = { ...row, delivery: { state: "steering", steerId: "s", deliveryId: "d", runId: "r", reservedAt: "now", outcome: "unknown" } }
  for (const valid of [snapshot, { ...snapshot, rows: [row] }, { ...snapshot, claims: [claim] }, { ...snapshot, steering: [reservation] }]) {
    assert.deepEqual((await reply({ ...receipt, snapshot: valid })).snapshot, valid)
  }
  for (const invalid of [{ workspaceId: "elsewhere" }, { conversationId: "other" }, { rows: "x" }, { rows: [{}] },
    { claims: [row] }, { steering: [claim] }, { sequence: -1 }, { sequence: 0.1 }, { capabilities: {} }]) {
    const answer = await reply({ ...receipt, snapshot: { ...snapshot, ...invalid } })
    assert.equal(answer.snapshot, null)
    assert.equal(answer.result.status, "delivered")
  }
})

test("the checked queued steer projection detects each wire or policy mutation", async t => {
  const { queuedSteerOperation, renderQueuedSteerClient } = await import("../../scripts/contracts/render-run-queued-steer.mjs")
  const { planMutations, mutateDeclaration } = await import("../../scripts/contracts/agent-action-mutation-plan.mjs")
  const { generateAgentScreen } = await import("../../scripts/contracts/generate-agent-screen.mjs")
  assert.equal(generateAgentScreen(read), read("lib/generated/contracts/agent-screen/index.ts"))
  const op = queuedSteerOperation(read)
  const projection = declaration => {
    const { policy, ...wire } = declaration
    return { client: renderQueuedSteerClient(declaration), wire }
  }
  const expected = { client: read("lib/agent/codevalancheRunQueuedSteer.ts"),
    wire: JSON.parse(read("desktop/native/rust/codevalanche-agent-runtime/src/http/message_contract.json")).operations[id] }
  assert.deepEqual(projection(op), expected)
  const cases = planMutations(id, op)
  const refused = []
  for (const item of cases) {
    const changed = mutateDeclaration(op, item)
    let candidate
    try { candidate = projection(changed) } catch (error) {
      assert.match(error.message, /^Unsupported queued steer declaration$/u, item.id)
      refused.push(item.id)
      continue
    }
    assert.notDeepEqual(candidate, expected, item.id)
  }
  assert.deepEqual(projection(queuedSteerOperation(read)), expected)
  t.diagnostic(JSON.stringify({ operation: id, total: cases.length, refused, changed: cases.filter(c => !refused.includes(c.id)).map(c => c.id) }))
})

test("queued steer shares trimmed action defaults and rejection cases with the native parser", async () => {
  const cases = JSON.parse(read("tests/contracts/queued-steer-actions.json"))
  for (const [fields, expected] of cases) {
    const calls = []
    const fetchImpl = async (_, init) => {
      calls.push(JSON.parse(init.body).action)
      return Response.json(receipt)
    }
    const { result } = await submit({ ...input, ...fields, fetchImpl })
    const label = JSON.stringify(fields)
    if (expected.startsWith("queued_steer_")) {
      assert.deepEqual(calls, [], label)
      assert.equal(result.status, "unavailable", label)
      assert.equal(result.reason, expected, label)
    } else {
      assert.deepEqual(calls, [expected], label)
      assert.equal(result.status, "delivered", label)
    }
  }
})

test("queued delivery requires a completed reply bound to the submitted owner", async () => {
  for (const status of [201, 202, 206]) assert.equal((await reply(receipt, status)).result.status, "unavailable")
  for (const extra of [{ code: "refused" }, { errorCode: "denied" }, { workspaceId: "other" },
    { runId: "other" }, { conversationId: "other" }, { deliveryId: "other" }, { rowId: "other" }]) {
    const response = await reply({ ...receipt, ...extra, snapshot })
    assert.equal(response.result.status, "unavailable")
    assert.equal(response.snapshot, null)
  }
  assert.equal((await reply({ ...receipt, ...input })).result.status, "delivered")
})

test("queued delivery checks response fields and status against the Rust writer", async () => {
  const { queuedSteerOperation } = await import("../../scripts/contracts/render-run-queued-steer.mjs")
  const prefix = "desktop/native/rust/codevalanche-agent-runtime/src/"
  const op = queuedSteerOperation(read)
  assert.equal(op.policy.response.status, 200)
  assert.deepEqual(op.policy.response.nullableText, ["reason","messageId","createdAt","body"])
  for (const [file, from, to] of [
    ["runtime/queued_steer.rs", 'message_id: self.message_id', 'message_id: self.created_at'],
    ["runtime/queued_steer.rs", 'status: self.status', 'state: self.status'],
    ["runtime/queued_steer.rs", 'pub created_at: Option<String>,\n    pub body: Option<String>,\n    pub snapshot', 'pub created_on: Option<String>,\n    pub body: Option<String>,\n    pub snapshot'],
    ["runtime/queued_steer.rs", 'self.status == "delivered" || self.status == "discarded"', 'self.status == "delivered"'],
    ["http/runs/queued_steer.rs", 'AgentResponse::json(200, &outcome.route_body())', 'AgentResponse::json(202, &outcome.route_body())'],
  ]) {
    const source = read(prefix + file)
    assert.ok(source.includes(from), from)
    assert.throws(() => queuedSteerOperation(name => name === prefix + file ? source.replace(from, to) : read(name)),
      /queued steer response/, from)
  }
})
