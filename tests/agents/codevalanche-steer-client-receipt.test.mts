import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { SteerReceiptSchema, type SteerReceipt } from "../../lib/agent/codevalancheSteerWire.ts"
import { steerBodyHash, steerIntentKey } from "../_helpers/steerReceiptHash.mts"
import type { SteerClientRecord } from "../../lib/agent/codevalancheSteerClientOutboxContract.ts"

const codec = await import("../../lib/agent/codevalancheSteerClientReceipt.ts").catch(() => null)
const scope = { tenantId: "tenant-A", userId: "user-A", workspaceId: "ws", conversationId: "conv", runId: "run", intentId: "intent-1" }
const message = " exact \r\nș🙂 e\u0301 "
function receipt(): SteerReceipt {
  return SteerReceiptSchema.parse({ format: "codevalanche.steer_receipt.v1", scope, key: steerIntentKey(scope), bodySha256: steerBodyHash(message),
    message, materials: [], attemptId: "9c348c35-9e52-4c1e-b949-0236675d40a2", phase: "accepted", createdAt: "2026-10-15T00:00:00.000Z",
    native: { harnessId: "codex", acceptedAt: "2026-10-15T00:00:01.000Z" }, refusal: null, projection: "pending" })
}
function record(): SteerClientRecord {
  return { identity: { ...scope, authorityKey: "owner-selection-A", turnId: "turn", harnessId: "codex", driverId: "lmstudio", accountKey: "connection-A", modelId: "model-A" },
    message, bodyIdentity: steerBodyHash(message), materials: [], attachmentSnapshot: null, draftRevision: "r1",
    key: "fixture-key", namespace: "fixture-namespace", version: 1, createdAt: "2026-10-15T00:00:00.000Z", phase: "inflight", attemptId: "client-attempt", receipt: null, reason: null }
}
function port(transport: { send?: (wire: unknown) => Promise<unknown>; lookup?: (wire: unknown) => Promise<unknown> } = {}, isCurrent = () => true) {
  assert.ok(codec, "browser-safe binding to Sol1 receipt is missing")
  return codec.createSteerClientReceiptPort({ isCurrent, transport: { send: transport.send ?? (async () => ({ ok: true, receipt: receipt() })),
    lookup: transport.lookup ?? (async () => ({ receipt: receipt() })) } })
}

test("browser SHA uses the exact existing Sol1 canonical body identity, preserving Unicode and whitespace", async () => {
  assert.ok(codec, "browser-safe binding to Sol1 receipt is missing")
  for (const text of [message, "x", " x ", "e\u0301", "é"]) assert.equal(await codec.computeSteerClientBodyIdentity(text), steerBodyHash(text))
  assert.notEqual(await codec.computeSteerClientBodyIdentity("é"), await codec.computeSteerClientBodyIdentity("e\u0301"))
})

test("actual Sol1 accepted receipt binds the full captured owner/run/body and pending projection remains accepted", async () => {
  const ack = port(), expected = record(), result = await ack.inspect(await ack.send(expected), expected)
  assert.equal(result.kind, "accepted")
  if (result.kind === "accepted") {
    assert.deepEqual(result.identity, expected.identity)
    assert.equal(result.bodyIdentity, expected.bodyIdentity)
    assert.deepEqual(result.receipt, receipt())
  }
})

test("transport sends only existing wire fields and read-only lookup always uses reconcile action", async () => {
  let sends = 0, lookups = 0
  const ack = port({ send: async wire => { sends++; assert.deepEqual(wire, { runId: "run", messageId: "intent-1", message, materials: [], action: "deliver" }); return { receipt: receipt() } },
    lookup: async wire => { lookups++; assert.deepEqual(wire, { runId: "run", messageId: "intent-1", message, materials: [], action: "reconcile" }); return { receipt: receipt() } } })
  const expected = record()
  await ack.send(expected); await ack.lookup(expected)
  assert.equal(sends, 1); assert.equal(lookups, 1)
})

test("wrong owner/run/content/native identity and forged success cannot become accepted", async () => {
  const ack = port(), expected = record()
  const good = receipt()
  const invalid = [ { ok: true }, { status: "accepted", receipt: null },
    ...Object.keys(scope).map(field => ({ receipt: { ...good, scope: { ...scope, [field]: "foreign" } } })),
    { receipt: { ...good, message: "changed" } }, { receipt: { ...good, bodySha256: "f".repeat(64) } },
    { receipt: { ...good, key: "f".repeat(64) } }, { receipt: { ...good, native: { ...good.native, harnessId: "claude-code" } } },
    { receipt: { ...good, attemptId: "not-uuid" } }, { receipt: { ...good, native: null } },
    { receipt: { ...good, materials: [{ absolutePath: "C:/not-authority" }] } },
    { receipt: { ...good, refusal: "contradiction" } }, { receipt: { ...good, unexpected: "not-v1" } } ]
  for (const raw of invalid) assert.equal((await ack.inspect(raw, expected)).kind, "unknown", JSON.stringify(raw))
})

test("dispatching stays unknown, signed explicit refusal stays refused and files never become a text-only Steer", async () => {
  let sends = 0
  const ack = port({ send: async () => { sends++; return { receipt: receipt() } } })
  const expected = record(), good = receipt()
  assert.equal((await ack.inspect({ receipt: { ...good, phase: "dispatching", native: null } }, expected)).kind, "unknown")
  assert.equal((await ack.inspect({ receipt: { ...good, phase: "refused", native: null, refusal: "turn_rejected" } }, expected)).kind, "refused")
  // Files ride a steer now (attachment-store references, part of the body
  // identity), but never outside that identity and never as a client-made
  // snapshot. RETIRED HERE: any file refused as "steer_materials_unsupported".
  for (const [withFiles, reason] of [
    [{ ...expected, materials: [{ type: "attachment", batchId: "b", id: "image" }] }, "steer_body_identity_conflict"],
    [{ ...expected, attachmentSnapshot: { selected: ["image"] } }, "steer_materials_invalid"],
  ] as const) {
    const result = await ack.inspect(await ack.send(withFiles), withFiles)
    assert.equal(result.kind, "refused")
    if (result.kind === "refused") assert.equal(result.reason, reason)
  }
  assert.equal(sends, 0)
})

test("authority withdrawn while hashing prevents send, while a bound late ACK still remains accepted", async () => {
  let current = true, sends = 0
  const ack = port({ send: async () => { sends++; return { receipt: receipt() } } }, () => current)
  const expected = record(), pending = ack.send(expected)
  current = false
  await assert.rejects(pending, /authority_withdrawn/)
  assert.equal(sends, 0)
  assert.equal((await ack.inspect({ receipt: receipt() }, expected)).kind, "accepted")
})

test("production HTTP client uses the same authenticated route and never sends client authority labels", async () => {
  assert.ok(codec, "browser-safe binding to Sol1 receipt is missing")
  const actions: unknown[] = []
  const ack = codec.createSteerClientHttpReceiptPort({ isCurrent: () => true, fetchImpl: async (url, options) => {
    assert.equal(url, "/api/codevalanche-desktop/agent/runs/run/steer")
    assert.equal(options?.method, "POST"); assert.equal(options.credentials, "same-origin"); assert.equal(options.cache, "no-store")
    const body = JSON.parse(String(options.body))
    assert.deepEqual(Object.keys(body).sort(), ["action", "materials", "message", "messageId"])
    actions.push(body.action)
    return Response.json({ ok: true, receipt: receipt() })
  } })
  const expected = record()
  assert.equal((await ack.inspect(await ack.send(expected), expected)).kind, "accepted")
  assert.equal((await ack.inspect(await ack.lookup(expected), expected)).kind, "accepted")
  assert.equal((await ack.inspect(await ack.lookup(expected), expected)).kind, "accepted")
  assert.deepEqual(actions, ["deliver", "reconcile", "reconcile"])
})
