import assert from "node:assert/strict"
import fs from "node:fs"
import test from "node:test"
import { parseCodevalancheAgentEventLine as eventLine } from "../../lib/agent/codevalancheAgentDurableEventLogFileUtils.ts"
import {
  parseCodevalancheAgentDurableAuditLine as auditLine, verifyAnchor, verifyHead,
} from "../../lib/agent/codevalancheAgentDurableEventLogIndex.ts"
import { upcastCodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentEventUpcast.ts"

const json = JSON.stringify
const event = {
  v: 1, runId: "r1", seq: 1, kind: "tool.resolved", ts: "2026-01-02T03:04:05Z",
  payloadV: 0, payload: { toolCallId: "tool1", result: "ș🧪" }, extra: [1, null],
}
const audit = {
  v: 1, runId: "r1", seq: 1, algorithm: "hmac-sha256", line: 1, keyId: "id",
  previousMac: null, eventHash: "sha256:" + "1".repeat(64), mac: "2".repeat(64), trace: {},
}
const head = {
  v: 1, algorithm: audit.algorithm, keyId: "id", logId: "journal", eventCount: 0,
  lastMac: null, eventsBytes: 0, auditBytes: 0, mac: "3".repeat(64),
}
const paths = { headPath: "<fixture-head>", anchorPath: "<fixture-anchor>" }

test("journal event preserves a v0 tool result for the real upcaster and a future kind", () => {
  // Historical envelope from agent-actions-1190-journal.test.mts.
  const started = {
    v: 1, runId: "run_fixture", seq: 1, ts: "2026-01-01T00:00:00.000Z", kind: "run.started", payloadV: 1,
    payload: { actor: { id: "fixture", kind: "local_user" }, workspace: { id: "fixture" }, permissionSnapshot: [], goal: "Fixture" },
  }
  assert.deepEqual(eventLine(json(started), 1), started)
  const row = eventLine(json(event), 17)
  assert.deepEqual(row, event)
  assert.equal(upcastCodevalancheAgentEvent(row).payload.output, "ș🧪")
  for (const payload of [null, 0, false, ["future"]]) {
    const next = { ...event, kind: "future.extension", payloadV: 2, payload }
    assert.deepEqual(eventLine(json(next), 18), next)
  }
})

test("journal event refuses a malformed envelope with the original line number", () => {
  for (const raw of ["{", "null", "[]", "false", ...[
    { v: 0 }, { kind: [] }, { runId: "" }, { seq: 0 }, { seq: "1" }, { seq: 1.5 },
    { seq: 2 ** 53 }, { ts: {} }, { payloadV: -1 }, { payloadV: "1" }, { payload: undefined },
  ].map(change => json({ ...event, ...change }))]) {
    assert.throws(() => eventLine(raw, 91), /invalid_codevalanche_agent_event_jsonl_line:91$/, raw)
  }
})

test("journal audit accepts a first or subsequent entry without projecting signed fields", () => {
  assert.deepEqual(auditLine(json(audit), 1), audit)
  const next = { ...audit, previousMac: audit.mac, line: 2, seq: 2 }
  assert.deepEqual(auditLine(json(next), 2), next)
})

test("journal audit rejects truthy non-string fields and non-integral pointers", () => {
  for (const change of [
    { runId: {} }, { keyId: [] }, { eventHash: 1 }, { mac: {} }, { previousMac: false },
    { previousMac: undefined }, { seq: 1.5 }, { line: "1" }, { v: 2 }, { algorithm: "missing" },
  ]) assert.throws(() => auditLine(json({ ...audit, ...change }), 27), /invalid_codevalanche_agent_event_audit_jsonl_line:27$/)
})

test("journal anchor recognizes an empty head and still reports rollback", t => {
  let anchor = head
  t.mock.method(fs, "readFileSync", file => json(file === paths.headPath ? head : anchor))
  assert.equal(verifyAnchor(paths), null)
  anchor = { ...head, eventCount: 2, lastMac: audit.mac, eventsBytes: 10, auditBytes: 12 }
  assert.deepEqual(verifyAnchor(paths), {
    state: "rollback-detected", reason: "codevalanche_agent_event_log_rollback_detected:2:0",
  })
})

test("journal equality of two invalid anchors never means success", t => {
  let body
  t.mock.method(fs, "readFileSync", () => body)
  for (body of ["{}", "null", "[]", ...[
    { logId: null }, { eventCount: "0" }, { lastMac: [] }, { auditBytes: -1 }, { eventsBytes: 2 ** 53 },
  ].map(change => json({ ...head, ...change }))]) {
    assert.equal(verifyAnchor(paths)?.state, "anchor-mismatch", body)
  }
})

test("journal head retains distinct malformed JSON, shape and count diagnostics", t => {
  let raw = "{"
  t.mock.method(fs, "readFileSync", () => raw)
  const input = { paths, audit: head, eventCount: 0, lastMac: null }
  assert.equal(verifyHead(input), "codevalanche_agent_event_log_head_invalid_json")
  raw = json({ ...head, eventCount: "0" })
  assert.equal(verifyHead(input), "codevalanche_agent_event_log_head_count_mismatch")
  for (raw of [json({ ...head, extra: true }), json({ ...head, mac: undefined }), "null"]) {
    assert.equal(verifyHead(input), "codevalanche_agent_event_log_head_invalid_shape")
  }
})
