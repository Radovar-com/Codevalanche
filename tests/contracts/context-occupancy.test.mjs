import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import {
  createLiveCodevalancheAgentContextOccupancyReader as reader,
  isCodevalancheNativeContextReset as reset,
} from "../../lib/agent/codevalancheAgentContextOccupancy.ts"
import { readContextWindow } from "../../lib/desktop/codexCliRunNotificationProjection.ts"
import { deriveProviderReportedOccupancyPercent } from "../../app/studio/_components/contextWindowUsage.ts"

const codex = { selectedModelId: "codex:gpt-5", connectionId: "a".repeat(32) }
const claude = { selectedModelId: "anthropic-cli:sonnet", connectionId: "b".repeat(32) }
const request = { ...codex, threadId: "t", turnId: "u" }
const rows = JSON.parse(readFileSync(new URL("./codex-retained-context.json", import.meta.url), "utf8"))
const stdout = value => ({ kind: "tool.stdout", payload: { chunk: JSON.stringify(value) } })
const evidence = (value, stdoutLine) => ({ kind: "evidence.added", payload: { kind: "stream_json",
  capabilityId: "external_agent.run", stdoutLine, content: JSON.stringify(value) } })
const semantic = (eventType, raw) => ({
  schema: "codevalanche.harness_semantic_event.v1", harnessId: "codex", eventType, raw: { type: eventType, ...raw },
})
const frame = tokenUsage => semantic("thread/tokenUsage/updated", { tokenUsage })
const context = { format: "codevalanche.harness_context.v1" }
const active = report => report && [report.activeContextTokens, report.effectiveWindowTokens]

test("live Codex readings and percentages match the shared native corpus", () => {
  assert.equal(rows.length, 20)
  for (const { usage, reading } of rows) {
    const read = reader(codex)
    const raw = frame(usage)
    assert.equal(read(evidence(raw, false)), null)
    for (const event of [stdout(raw), evidence(raw, true)]) {
      const report = read(event)
      assert.equal(JSON.stringify(active(report)), JSON.stringify(reading))
      if (reading?.[1]) {
        const percent = deriveProviderReportedOccupancyPercent({ ...report, kind: "retained_context" })
        assert.equal(percent, Math.min(100, Math.round(reading[0] / reading[1] * 1000) / 10))
      }
    }
  }
})

test("completed Codex readings reject an unsafe sum and a zero provider window", () => {
  const tokenUsage = { last: { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1 } }
  assert.equal(readContextWindow({ ...request, tokenUsage }), null)
  for (const { usage, reading } of rows) {
    const result = readContextWindow({ ...request, tokenUsage: usage })
    assert.equal(JSON.stringify(result && [result.activeContextTokens, result.modelContextWindowTokens]),
      JSON.stringify(reading), JSON.stringify(usage))
  }
})

test("the native local window still takes precedence over Codex telemetry", () => {
  const tokenUsage = { last: { totalTokens: 42 }, modelContextWindow: 0 }
  const localEngine = { effectiveWindowTokens: 8192, maxWindowTokens: 32768 }
  const result = readContextWindow({ ...request, tokenUsage, localEngine })
  assert.equal(result.modelContextWindowTokens, 8192)
  assert.equal(result.activeContextTokens, 42)
})

test("Codex preserves run settings through unrelated messages and resets on completed compaction", () => {
  const read = reader(codex)
  assert.equal(read(stdout({ ...context, source: "codex_cli", windowSource: "harness_default",
    configuredAutoCompactTokenLimit: 90 })), null)
  for (const chunk of ["{", "null", "[]", "false", "42", '{"format":"unsupported"}']) {
    assert.equal(read({ kind: "tool.stdout", payload: { chunk } }), null)
  }
  const raw = frame({ last: { totalTokens: 25 }, modelContextWindow: 100 })
  assert.equal(read(stdout({ ...raw, harnessId: "other" })), null)
  assert.equal(read(stdout({ ...raw, raw: { ...raw.raw, type: "other" } })), null)
  const report = read(stdout(raw))
  assert.equal(report.effectiveWindowSource, "harness_default")
  assert.equal(report.autoCompactThresholdTokens, 90)
  const item = { type: "contextCompaction" }
  assert.equal(reset(stdout(semantic("item/started", { item }))), false)
  assert.equal(reset(stdout(semantic("item/completed", { item }))), true)
})

test("Claude request telemetry is decoded once and keeps only main-thread measurements", t => {
  const read = reader(claude)
  const line = evidence({ ...context, source: "claude_cli", activeContextTokens: 15,
    effectiveWindowTokens: 200, learnedAutoCompactThresholdTokens: 140, windowSource: "learned" }, false)
  const parse = t.mock.method(JSON, "parse")
  const report = read(line)
  assert.deepEqual(active(report), [15, 200])
  assert.equal(report.autoCompactThresholdTokens, 140)
  assert.equal(report.autoCompactThresholdSource, "learned")
  assert.equal(report.effectiveWindowSource, "learned")
  assert.equal(parse.mock.calls.filter(call => call.arguments[0] === line.payload.content).length, 1)
  assert.equal(read(evidence({ type: "assistant", parent_tool_use_id: "child",
    message: { usage: { input_tokens: 300 } } }, false)), null)
})

test("Claude results bind the window to the reported model and cannot resurrect compacted usage", () => {
  const read = reader(claude)
  const usage = { input_tokens: 4, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 }
  assert.deepEqual(active(read(stdout({ type: "assistant", message: { model: "m", usage } }))), [9, null])
  const result = stdout({ type: "result", num_turns: 2, usage: { input_tokens: 300 },
    modelUsage: { other: { contextWindow: 800 }, m: { contextWindow: 100 } } })
  assert.deepEqual(active(read(result)), [9, 100])
  const boundary = { type: "system", subtype: "compact_boundary" }
  assert.equal(reset(stdout({ ...boundary, parent_tool_use_id: "child" })), false)
  assert.equal(reset(stdout(boundary)), true)
  assert.equal(read(stdout(boundary)), null)
  assert.equal(read(result), null)
  const iterations = [{ input_tokens: 900 }, usage]
  assert.deepEqual(active(read(stdout({ type: "result", usage: { iterations } }))), [9, null])
})

test("Rust context stdout and semantic envelopes reach the live meter with the original field names", () => {
  // Extract the two flat json! forms. Substitutions are synthetic values for
  // their existing bindings. No Rust expression is evaluated by this test.
  const source = file => readFileSync("desktop/native/rust/" + file, "utf8")
  const envelope = (text, start, end, variables) => {
    const body = text.split(start)
    assert.equal(body.length, 2)
    const fields = body[1].split(end)
    assert.ok(fields.length >= 2)
    const raw = fields[0].replace(/:\s*([a-z_][a-z_.]*)\s*(?=[,}])/g, (_, key) => {
      assert.ok(Object.hasOwn(variables, key), key)
      return ":" + JSON.stringify(variables[key])
    })
    return JSON.parse(raw)
  }
  const collector = source("codevalanche-claude-adapter/src/lib.rs")
    .split("fn request_usage(")[1].split("/// The non-terminal")[0].replace(/\s+/g, "")
  const semantic = source("codevalanche-codex-adapter/src/semantic.rs")
    .split("collect_links(raw,")[1].split("fn collect_links(")[0].replace(/\s+/g, "")
  const method = "thread/tokenUsage/updated"
  const raw = { type: method, tokenUsage: { last: { totalTokens: 10 }, modelContextWindow: 80 } }
  function checkClaude(text) {
    const event = envelope(text, "self.stdout(json!(", "));", { tokens: 11, "self.window": 70 })
    assert.equal(event.source, "claude_cli")
    assert.deepEqual(active(reader(claude)(stdout(event))), [11, 70])
  }
  function checkCodex(text) {
    const event = envelope(text, "json!(", ")", { raw, harness: "codex", event_type: method, links: [], presentation: {} })
    assert.deepEqual(active(reader(codex)(evidence(event, true))), [10, 80])
  }
  for (const [text, check, markers] of [
    [collector, checkClaude, ["format", "codevalanche.harness_context.v1", "source", "activeContextTokens", "effectiveWindowTokens", ":tokens", ":self.window"]],
    [semantic, checkCodex, ["schema", "codevalanche.harness_semantic_event.v1", "harnessId", "eventType", '"raw"', ":raw"]],
  ]) {
    check(text)
    for (const marker of markers) {
      const bad = text.replace(marker, marker === '"raw"' ? '"renamed"' : marker + "_changed")
      assert.notEqual(bad, text)
      assert.throws(() => check(bad), marker)
    }
  }
})
