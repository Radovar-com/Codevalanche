import assert from "node:assert/strict"
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawnSync, execFileSync } from "node:child_process"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = fileURLToPath(new URL("../../..", import.meta.url))
const generate = (...args) => spawnSync(process.execPath, [path.join(root, "scripts/generate-companion-contracts.mjs"), ...args], { cwd: root, encoding: "utf8" })

test("S1 canonical companion family generates reproducibly and check never writes", async () => {
  const { buildCompanionArtifacts } = await import("../../../scripts/generate-companion-contracts.mjs")
  const first = buildCompanionArtifacts(root)
  assert.deepEqual(first, buildCompanionArtifacts(root))
  const before = readFileSync(path.join(root, "desktop/bridge/generated/companionValidators.js"), "utf8")
  const checked = generate("--check")
  assert.equal(checked.status, 0, checked.stderr)
  assert.equal(readFileSync(path.join(root, "desktop/bridge/generated/companionValidators.js"), "utf8"), before)
  const dir = mkdtempSync(path.join(tmpdir(), "companion-contract-s1-"))
  try {
    for (const [name, content] of Object.entries(first)) writeFileSync(path.join(dir, name), content)
    const mutated = path.join(dir, "companionContracts.d.ts")
    writeFileSync(mutated, "manual drift\n")
    const outcome = generate("--check", "--output-dir", dir)
    assert.equal(outcome.status, 1, outcome.stderr)
    assert.match(outcome.stderr, /drift.*companionContracts\.d\.ts/)
    assert.equal(readFileSync(mutated, "utf8"), "manual drift\n")
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("S1 standalone validators have a closed portable runtime and reject unsafe numeric values", async () => {
  const validators = await import("../generated/companionValidators.js")
  const source = readFileSync(path.join(root, "desktop/bridge/generated/companionValidators.js"), "utf8")
  assert.doesNotMatch(source, /\b(?:require|import|eval|Function|process|Buffer|global|globalThis)\b|node:/)
  for (const seq of [Infinity, NaN, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(validators.validateCompanionAgentEvent({ v: 1, runId: "r", seq, ts: "now", kind: "future.kind", payloadV: 1, payload: {} }), false)
  }
  assert.equal(validators.validateCompanionAgentEvent({ v: 1, runId: "r", seq: 1, ts: "now", kind: "future.kind", payloadV: 1, payload: { provider: { native: "unchanged" } } }), true)
})

test("S1 every bridge wire route has canonical request and response contract ownership", async () => {
  const schema = JSON.parse(readFileSync(path.join(root, "desktop/bridge/companionProtocol.schema.json")))
  const { listRoutes } = await import("../policy.mjs")
  for (const route of listRoutes()) {
    assert.ok(schema["x-wire-routes"][route.id], route.id)
    const wire = schema["x-wire-routes"][route.id]
    for (const name of [wire.request, wire.response].filter(Boolean)) assert.ok(schema.$defs[name], name)
  }
  assert.ok(schema["x-wire-routes"]["push-token"])
  // Live consumer coverage is asserted separately; definition counts do not prove adoption.
})

test("S1 generated structural guards preserve legacy normalization, trimming and exact refusals", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "companion-contract-s1-legacy-"))
  try {
    const file = path.join(dir, "legacy-policy.mjs")
    writeFileSync(file, execFileSync("git", ["show", "cb2520aa4beb1d369d00bad6cdaba0f8b7a90e00:desktop/bridge/policy.mjs"], { cwd: root }))
    const old = await import(pathToFileURL(file))
    const current = await import("../policy.mjs")
    const cases = {
      buildCompanionModelChoice: { connectionId: "conn_1", driverId: "codex-cli", modelId: "model_1", harnessId: "codex", harnessConnectionId: "conn_1" },
      buildCompanionRunStartBody: { workspaceRoot: "/fixture", prompt: "p", modelId: "model_1", conversationId: "conversation_1", reasoningEffort: "high", admissionKey: "ad_1", modelChoice: null, nativePermission: { contractId: "codex", value: "provider-native/profile" }, attachmentBatchId: "batch_1", attachmentIds: ["att_1"] },
      buildCompanionAttachmentBody: { workspaceRoot: "/fixture", batchId: "batch_1", fileName: "f.txt", mimeType: "text/plain", contentBase64: "eA==" },
      buildCompanionRunCancelBody: { reason: "human decision", autoCancelIfSafe: true },
      buildCompanionQuestionAnswerBody: { requestId: "q_1", answers: { q: { freeText: "human words", selectedOptionIds: ["option_1"] } } },
      buildCompanionNativeApprovalBody: { approvalId: "ap_1", scope: "terminal.exec", protocolVersion: 1 },
      buildCompanionRunRecoverBody: { decision: "verify", protocolVersion: 1, displayPrompt: "human words" },
      buildCompanionVoiceBody: { action: "transcribe", preference: "auto", modelId: "model_1", durationMs: 300, contentBase64: "eA==" },
    }
    // #91 (owner, 11 Oct 2026): the prompt limit rose to the desktop's 80 000, so
    // the over-limit probe sits above BOTH limits and both policies refuse it.
    const values = [undefined, null, true, false, 0, -1, 1.5, Infinity, NaN, "", " ", "a", "../escape", [], {}, ["ok"], "x".repeat(80001)]
    for (const [name, valid] of Object.entries(cases)) {
      const args = [{ decision: "allow-once" }]
      const corpus = [valid, null, [], 7, { ...valid, unknownField: "discard" }]
      for (const field of Object.keys(valid)) for (const value of values) corpus.push({ ...valid, [field]: value })
      if (name === "buildCompanionQuestionAnswerBody") {
        for (const questionId of ["bad id", "../escape", "", "__proto__"]) corpus.push({ ...valid, answers: JSON.parse(`{${JSON.stringify(questionId)}:{"freeText":"words"}}`) })
      }
      for (const candidate of corpus) assert.deepEqual(current[name](candidate, ...args), old[name](candidate, ...args), `${name}: ${JSON.stringify(candidate)}`)
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("S1 raw receive contracts retain legacy catalog and attachment normalization inputs", async () => {
  const v = await import("../generated/companionValidators.js")
  // These optional receive fields are normalized by companionClient, rather
  // than demanded from older desktops. The normalized output types stay full.
  assert.equal(v.validateCompanionOptionsResponse({ workspaces: [{ id: "w", rootDir: "/fixture" }] }), true)
  assert.equal(v.validateCompanionOptionsResponse({ workspaces: [], conversations: [{ id: "c", workspaceId: "w", title: "Title", messages: [{ id: "m", role: "assistant", body: "original words", createdAt: "now" }] }] }), true)
  assert.equal(v.validateCompanionModelsResponse({ models: [{ id: "model", connections: [{ connectionId: "conn", profileId: "profile" }] }], connections: [{ connectionId: "conn", driverId: "driver" }] }), true)
  assert.equal(v.validateCompanionModelsResponse({ models: [{ id: "model", nativePermissionContract: { id: "codex", kind: "external-harness", label: "Provider", defaultValue: "profile", options: [{ value: "profile", label: "Profile" }] } }] }), true)
  assert.equal(v.validateCompanionAttachmentResponse({ attachment: { id: "att", batchId: "batch" } }), true)
  assert.equal(v.validateCompanionModelsResponse({ models: [{ id: 1 }] }), false)
  assert.equal(v.validateCompanionAttachmentResponse({ attachment: { id: "att" } }), false)
})

test("S1 audit wire shape validates actual public rows and refuses missing observation fields", async () => {
  const v = await import("../generated/companionValidators.js")
  const row = { at: 1726228800000, routeId: "companion-run-approval", outcome: "write_relayed", runId: "run_1", decision: "allow-once" }
  assert.equal(v.validateCompanionAuditResponse({ ok: true, chainValid: false, entries: [row] }), true)
  for (const row of [{}, { at: 1, routeId: "r" }, { at: "not-a-time", routeId: "r", outcome: "done" }, { at: Infinity, routeId: "r", outcome: "done" }]) {
    assert.equal(v.validateCompanionAuditResponse({ ok: true, chainValid: true, entries: [row] }), false)
  }
})

test("S1 audit compatible receive path preserves mixed legacy rows and names known-row normalization", async () => {
  const v = await import("../generated/companionValidators.js")
  const mixed = { ok: true, chainValid: true, entries: [{ at: "5", routeId: "companion-run-start", outcome: "write_relayed", runId: "run_1" }, { bad: true }, { at: "x", routeId: "r", outcome: "o" }] }
  assert.equal(v.validateCompanionAuditReceiveResponse(mixed), true)
  assert.equal(v.validateCompanionAuditEntryReceive(mixed.entries[0]), true)
  assert.equal(v.validateCompanionAuditEntryReceive(mixed.entries[1]), false)
  assert.equal(v.validateCompanionAuditEntry({ ...mixed.entries[0], at: Number(mixed.entries[0].at) }), true)
  assert.equal(v.validateCompanionAuditEntry({ ...mixed.entries[2], at: Number(mixed.entries[2].at) }), false)
  assert.equal(v.validateCompanionAuditReceiveResponse({ entries: [] }), true)
  assert.equal(v.validateCompanionAuditReceiveResponse({ entries: [{}] }), false)
  assert.equal(v.validateCompanionAuditReceiveResponse({ entries: "invalid" }), false)
})
