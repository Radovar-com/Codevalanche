import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { classifyClaudeCliFrame, validateClaudeCliStreamJsonFrame } from "../../compat/motor-node/retained-claude/lib/desktop/claudeCliStreamJsonAdapter.ts"
import { classifyCodexAppServerFrame, validateCodexAppServerFrame } from "../../lib/desktop/codexAppServerAdapter.ts"
import { createProviderShadowValidation, providerShadowFrameType, validateProviderWireJson } from "../../lib/desktop/providerWireJson.ts"
import { providerCorpusManifest, readProviderWireCorpus } from "../_helpers/providerWireCorpus.mts"

test("shadow validation returns every frame untouched and never throws into the ingress", () => {
  const reported: string[] = []
  const shadow = createProviderShadowValidation((frameType) => { reported.push(frameType); throw new Error("reporter failure stays diagnostic") })
  const frame = { type: "result", result: null }
  assert.equal(shadow.observe("result:success", frame, () => false), frame)
  assert.equal(shadow.observe("result:success", frame, () => { throw new Error("validator failure is one more disagreement") }), frame)
  assert.equal(shadow.observe("assistant", frame, () => true), frame)
  assert.deepEqual(shadow.failures(), [{ frameType: "result:success", count: 2 }])
  assert.deepEqual(reported, ["result:success"])
  for (let index = 0; index < 100; index += 1) shadow.observe(`vendor/method-${index}`, frame, () => false)
  assert.equal(shadow.failures().length, 65, "distinct frame types stay bounded; the rest count as other")
  assert.equal(shadow.failures().find((row) => row.frameType === "other")?.count, 37)
  assert.deepEqual(
    [providerShadowFrameType(undefined), providerShadowFrameType(7), providerShadowFrameType(""), providerShadowFrameType("sk-ant secret text"), providerShadowFrameType("stream_event", "content_block_delta")],
    ["missing", "invalid", "empty", "other", "stream_event:content_block_delta"],
  )
})

test("existing provider corpus has pinned provenance and honest protocol coverage", () => {
  const corpus = readProviderWireCorpus()
  assert.deepEqual(providerCorpusManifest(corpus), JSON.parse(readFileSync("tests/fixtures/provider-wire-corpus.manifest.json", "utf8")))
  const counts = { claude_stream_json: 0, codex_test_frame: 0, vendor_schema: 0, facade_http_request: 0 }
  for (const entry of corpus) {
    const before = JSON.stringify(entry.value)
    assert.equal(validateProviderWireJson(entry.value), true, `${entry.source}:${entry.line}`)
    if (entry.kind === "claude_stream_json") assert.equal(validateClaudeCliStreamJsonFrame(entry.value), true, `${entry.source}:${entry.line}`)
    if (entry.kind === "codex_test_frame") assert.equal(validateCodexAppServerFrame(entry.value), true, `${entry.source}:${entry.line}`)
    assert.equal(JSON.stringify(entry.value), before, "adapters must preserve every vendor field")
    counts[entry.kind] += 1
  }
  for (const count of Object.values(counts)) assert.ok(count > 0)
})

test("dynamic JSON fields have explicit value-domain boundaries", () => {
  for (const value of [undefined, NaN, Infinity, -Infinity, 1n, () => {}, new Date(), { child: undefined }, { child: new Map() }]) assert.equal(validateProviderWireJson(value), false)
  const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic
  assert.equal(validateProviderWireJson(cyclic), false)
  assert.equal(validateProviderWireJson({ null: null, fraction: 0.15, unicode: "λ🙂", nested: [{ future: true }] }), true)
})

test("JSON aliases remain serializable while actual object cycles are refused", () => {
  const shared = { child: ["retained", 0.25] }
  assert.equal(validateProviderWireJson({ first: shared, second: shared }), true)
  const cycle: Record<string, unknown> = { shared }; cycle.cycle = cycle
  assert.equal(validateProviderWireJson(cycle), false)
})

test("future vendor fields and text remain intact without being declared known coverage", () => {
  const extra = { type: "future_vendor_frame", full_text: "λ🙂".repeat(10000), extension: { nested: [{ unrestricted: "retain exactly" }] } }
  assert.equal(validateClaudeCliStreamJsonFrame(extra), true)
  assert.equal(classifyClaudeCliFrame(extra), "vendor_extension")
  const futureCodex = { method: "vendor/future", params: { model: "future-model", extension: extra } }
  assert.equal(validateCodexAppServerFrame(futureCodex), true)
  assert.equal(classifyCodexAppServerFrame(futureCodex), "vendor_extension")
  assert.equal(futureCodex.params.extension, extra)
  assert.equal(validateCodexAppServerFrame({ method: "vendor/future", params: [extra] }), true)
})

test("independent envelope and payload mutations are refused", () => {
  for (const frame of [null, [], { type: "" }, { type: "result", is_error: "true" }, { type: "result", result: {} }, { type: "assistant", message: { content: [{ type: "text", text: 6 }] } }, { type: "stream_event", event: [] }, { type: "rate_limit_event", rate_limit_info: [] }, { type: "system", session_id: {} }]) assert.equal(validateClaudeCliStreamJsonFrame(frame), false, JSON.stringify(frame))
  for (const frame of [null, [], {}, { method: 6 }, { method: "notification", params: "payload" }, { id: 0.4, method: "request" }, { id: 1 }, { id: 1, result: {}, error: {} }, { id: 1, error: "rejected" }, { method: "request", jsonrpc: "1.0" }]) assert.equal(validateCodexAppServerFrame(frame), false, JSON.stringify(frame))
})

test("Codex vendor error metadata remains dynamic so request_failed diagnostics keep their existing semantics", () => {
  for (const error of [{}, { code: "vendor-code", message: "native refusal", data: { future: [null, 2] } }, { code: -32001, message: "native refusal" }]) {
    const frame = { id: 1, error }
    assert.equal(validateCodexAppServerFrame(frame), true)
    assert.equal(frame.error, error)
  }
})

test("Codex request identifiers keep string and signed safe-integer vendor compatibility", () => {
  for (const id of ["", "vendor-request", -1, 0, Number.MAX_SAFE_INTEGER]) assert.equal(validateCodexAppServerFrame({ id, method: "vendor/request", params: {} }), true)
  for (const id of [null, {}, [], 0.5, Number.MAX_SAFE_INTEGER + 1]) assert.equal(validateCodexAppServerFrame({ id, method: "vendor/request", params: {} }), false)
})
