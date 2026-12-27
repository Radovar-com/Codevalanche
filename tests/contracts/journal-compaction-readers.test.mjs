import assert from "node:assert/strict"
import test from "node:test"
import {
  parseJournalArchiveIndex as readIndex, parseJournalArchiveMember as memberRows,
  parseJournalAuditHash as readHash, parseJournalBackup as readBackup, parseJournalPacing as readPacing,
} from "../../lib/agent/codevalancheAgentDurableEventLogJson.ts"

const json = JSON.stringify
const hash = "1".repeat(64), ts = "2026-01-02T03:04:05Z"
const pass = { id: "p1", createdAt: ts, archive: "archive/p1.jsonl.gz", archiveSha256: hash, archiveBytes: 78, records: 3 }
const member = { offset: 0, bytes: 42, firstLine: 3, lastLine: 8, records: 2, runIds: ["r1", "r2"] }
const next = { offset: 42, bytes: 36, firstLine: 10, lastLine: 10, records: 1, runIds: ["r1"] }
const index = {
  format: "codevalanche.journal-archive-index.v1", passId: pass.id, archive: pass.archive,
  sha256: hash, bytes: 78, records: 3, members: [member, next],
}
const event = { v: 1, runId: "r1", seq: 1, ts, kind: "tool.resolved", payloadV: 0, payload: { result: "ș🧪" } }
const header = { n: 3, r: "r1", s: 1, h: "sha256:" + hash }
const first = " " + json(event).replace(":", ": ") + " "
const row = (meta, line) => json(meta).slice(0, -1) + ',"event":' + line + "}"
const second = row({ ...header, n: 8, r: "r2", m: 1 }, json({ ...event, runId: "r2", payload: null }))
const body = (meta = header, line = first) => row(meta, line) + "\n" + second + "\n"

test("journal archive keeps old unmarked bytes, masked entries, extensions and sparse line numbers", () => {
  const withExtras = { ...index, extension: true }
  assert.deepEqual(readIndex(json(withExtras), pass), withExtras)
  for (const meta of [header, { ...header, m: 0 }]) {
    const rows = memberRows(body(meta), member)
    assert.equal(rows.length, 2)
    assert.deepEqual(rows[0], { lineNumber: 3, runId: "r1", seq: 1, masked: false, originalHash: header.h, line: first, event })
    assert.equal(rows[1].masked, true)
    assert.equal(rows[1].event.payload, null)
  }
})

test("journal archive checks member spans, run sets and ledger totals before selecting a run", () => {
  const empty = { ...index, members: [], records: 0, bytes: 0 }
  assert.deepEqual(readIndex(json(empty), { ...pass, records: 0, archiveBytes: 0 }), empty)
  for (const value of [
    null, empty, { ...index, members: [] }, { ...index, passId: "other" }, { ...index, archive: "other" },
    { ...index, records: 2 }, { ...index, sha256: "other" }, { ...index, bytes: 77 },
    ...[{ offset: 43 }, { bytes: -1 }, { runIds: [] }, { runIds: "r1" }, { runIds: [null] },
      { records: 1.1 }, { firstLine: 8 }, { lastLine: 9 }].map(change => ({ ...index, members: [member, { ...next, ...change }] })),
    { ...index, members: [{ ...member, runIds: ["r1", "r1"] }, next] },
  ]) assert.throws(() => readIndex(json(value), pass), /archive_index_mismatch/)
})

test("journal archive rejects conflicting embedded identity, ambiguous masking and invalid envelopes", () => {
  for (const change of [{ n: 0 }, { r: "other" }, { s: 2 }, { s: "1" }, { h: [] }, { m: "1" }, { m: null }]) {
    assert.throws(() => memberRows(body({ ...header, ...change }), member), /archive_record_invalid/)
  }
  assert.throws(() => memberRows(body(header, "null"), member), /event_jsonl_line:3$/)
})

test("journal archive never returns an empty or partial member on inconsistent metadata", () => {
  for (const raw of ["", second, body() + second, second + "\n" + body()]) {
    assert.throws(() => memberRows(raw, member), /archive_(index_mismatch|record_invalid)/)
  }
  assert.throws(() => memberRows(body(), { ...member, runIds: ["r1", "r3"] }), /archive_index_mismatch/)
})

test("journal compaction extracts only the hash of the requested audit line", () => {
  const entry = { line: 7, eventHash: "sha256:" + hash }
  assert.equal(readHash(json(entry), 7), hash)
  for (const value of [null, {}, { ...entry, line: "7" }, { ...entry, line: 8 }, { ...entry, eventHash: [entry.eventHash] },
    { ...entry, eventHash: entry.eventHash.slice(1) }]) {
    assert.throws(() => readHash(json(value), 7), /compaction_audit_unreadable:7$/)
  }
})

test("journal backup accepts prepared and retained documents and refuses ambiguous metadata", () => {
  const backup = {
    format: "codevalanche.journal-compaction-backup.v1", createdAt: ts, updatedAt: ts,
    state: "prepared", logId: "journal", eventCount: 0, eventsBytes: 0, auditBytes: 0,
    eventsSha256: hash, anchorPath: "fixture", hadLedger: false, restore: "fixture only", extra: 1,
  }
  assert.deepEqual(readBackup(json(backup)), backup)
  const kept = { ...backup, state: "committed", retained: "fixture" }
  assert.deepEqual(readBackup(json(kept)), kept)
  for (const raw of ["null", "{}", json({ ...backup, format: "future" })]) assert.throws(() => readBackup(raw), /backup_format_unknown/)
  for (const change of [
    { state: "pending" }, { eventCount: -1 }, { eventsBytes: "0" }, { auditBytes: 1.5 },
    { hadLedger: "false" }, { retained: false }, { eventsSha256: null }, { logId: [] }, { restore: true },
  ]) assert.throws(() => readBackup(json({ ...backup, ...change })), /backup_invalid/)
})

test("journal pacing alone may fall back to another check on unreadable metadata", () => {
  const state = {
    format: "codevalanche.journal-compaction-state.v1", checkedAtMs: 1, eventsBytes: 0,
    outcome: "skipped", reason: "insufficient_space",
  }
  assert.deepEqual(readPacing(json(state)), state)
  for (const change of [{ checkedAtMs: "1" }, { eventsBytes: -1 }, { outcome: false }, { reason: {} }]) {
    assert.equal(readPacing(json({ ...state, ...change })), null)
  }
})
