/**
 * The session record the screen builds and reads: what survives a crash so the
 * user comes back to the project, conversation and unsent draft they left.
 *
 * Identity fields are fail-closed: a snapshot whose ordering cannot be trusted
 * is refused outright, because a stale write that looks fresh silently loses
 * newer work. What the disk keeps is the engine's
 * (codevalanche-projects/tests/session_record.rs and recovery.rs).
 */
import assert from "node:assert/strict"
import test from "node:test"

import {
  buildCodevalancheSessionSnapshot,
  canonicalCodevalancheRecoveryJson,
  normalizeCodevalancheSessionSnapshot,
} from "../../lib/codevalanche/recovery/sessionSnapshotContract.ts"

function sampleSnapshot(overrides: Record<string, unknown> = {}) {
  return buildCodevalancheSessionSnapshot({
    revision: 1,
    savedAt: "2026-08-24T10:00:00.000Z",
    writerId: "window-a",
    project: { workspaceId: "ws_1", workspaceRoot: "/tmp/project", label: "Project" },
    conversationId: "conv_1",
    draft: {
      draftId: "ccd_1",
      body: "half-written thought",
      updatedAt: "2026-08-24T10:00:00.000Z",
      modelId: "model-x",
      mode: "chat",
      attachmentIds: ["att_1"],
      references: ["@file:src/a.ts"],
    },
    run: {
      runId: "run_1",
      observedStatus: "running",
      correlationId: "corr_1",
      workspaceRoot: "/tmp/project",
    },
    ...overrides,
  })
}

// --------------------------------------------------------------------------
// Contract
// --------------------------------------------------------------------------

test("a snapshot round-trips through canonical JSON without losing draft text", () => {
  const snapshot = sampleSnapshot()
  const decoded = normalizeCodevalancheSessionSnapshot(JSON.parse(canonicalCodevalancheRecoveryJson(snapshot)))
  assert.equal(decoded.ok, true)
  assert.ok(decoded.ok)
  assert.deepEqual(decoded.snapshot, snapshot)
  assert.deepEqual(decoded.degraded, [])
})

test("canonical JSON is key-order independent so the checksum is stable", () => {
  const a = canonicalCodevalancheRecoveryJson({ b: 1, a: { d: 2, c: 3 } })
  const b = canonicalCodevalancheRecoveryJson({ a: { c: 3, d: 2 }, b: 1 })
  assert.equal(a, b)
})

test("identity fields are fail-closed: an untrustworthy revision refuses the whole snapshot", () => {
  for (const [reason, mutate] of [
    ["not_an_object", () => 42],
    ["unsupported_schema_version", () => ({ ...sampleSnapshot(), schemaVersion: 2 })],
    ["invalid_revision", () => ({ ...sampleSnapshot(), revision: 1.5 })],
    ["invalid_revision", () => ({ ...sampleSnapshot(), revision: -1 })],
    ["invalid_saved_at", () => ({ ...sampleSnapshot(), savedAt: "yesterday" })],
    ["invalid_writer_id", () => ({ ...sampleSnapshot(), writerId: "  " })],
  ] as const) {
    const result = normalizeCodevalancheSessionSnapshot(mutate())
    assert.equal(result.ok, false, `expected refusal for ${reason}`)
    assert.ok(!result.ok)
    assert.equal(result.reason, reason)
  }
})

test("an unreadable draft degrades loudly instead of dropping the whole session", () => {
  const result = normalizeCodevalancheSessionSnapshot({ ...sampleSnapshot(), draft: { body: 12 } })
  assert.ok(result.ok)
  assert.equal(result.snapshot.draft, null)
  assert.deepEqual(result.degraded, ["draft_unreadable"])
  // The project and conversation the user was in are still there to return to.
  assert.equal(result.snapshot.conversationId, "conv_1")
  assert.equal(result.snapshot.project?.workspaceId, "ws_1")
})

test("an empty draft body is preserved, not treated as a missing draft", () => {
  const snapshot = sampleSnapshot()
  const result = normalizeCodevalancheSessionSnapshot({
    ...snapshot,
    draft: { ...snapshot.draft, body: "" },
  })
  assert.ok(result.ok)
  assert.equal(result.snapshot.draft?.body, "")
  assert.deepEqual(result.degraded, [])
})

test("unknown future keys are dropped rather than refused", () => {
  const result = normalizeCodevalancheSessionSnapshot({ ...sampleSnapshot(), somethingFromTheFuture: true })
  assert.ok(result.ok)
  assert.equal("somethingFromTheFuture" in result.snapshot, false)
})
