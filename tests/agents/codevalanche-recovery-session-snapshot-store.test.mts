/**
 * Durable session snapshot: the record that survives a crash so the user comes
 * back to the project, conversation and unsent draft they left.
 *
 * These tests pin the two things that make it trustworthy: identity fields are
 * fail-closed (a snapshot whose ordering cannot be trusted is refused outright,
 * because a stale write that looks fresh silently loses newer work), and the
 * on-disk generation pair degrades in a stated way (torn `current.json` falls
 * back to `previous.json` and SAYS it did, instead of reporting an empty
 * session which the UI would render as "nothing to recover").
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  buildCodevalancheSessionSnapshot,
  canonicalCodevalancheRecoveryJson,
  normalizeCodevalancheSessionSnapshot,
} from "../../lib/codevalanche/recovery/sessionSnapshotContract.ts"
import {
  createCodevalancheSessionSnapshotStore,
  resolveCodevalancheSessionSnapshotPaths,
} from "../../lib/codevalanche/recovery/sessionSnapshotStore.ts"

function tempRoot(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `codevalanche-recovery-${label}-`))
}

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

// --------------------------------------------------------------------------
// Store: normal operation
// --------------------------------------------------------------------------

test("save then load returns the snapshot from the current generation", () => {
  const store = createCodevalancheSessionSnapshotStore({ rootDir: tempRoot("save-load") })
  const saved = store.save(sampleSnapshot())
  assert.equal(saved.state, "saved")

  const loaded = store.load()
  assert.equal(loaded.state, "loaded")
  assert.ok(loaded.state === "loaded")
  assert.equal(loaded.source, "current")
  assert.equal(loaded.snapshot.draft?.body, "half-written thought")
})

test("loading an untouched root reports empty, not corrupt", () => {
  const loaded = createCodevalancheSessionSnapshotStore({ rootDir: tempRoot("empty") }).load()
  assert.equal(loaded.state, "empty")
})

test("a second save rotates the prior snapshot into the previous generation", () => {
  const rootDir = tempRoot("rotate")
  const store = createCodevalancheSessionSnapshotStore({ rootDir })
  store.save(sampleSnapshot())
  store.save(sampleSnapshot({ revision: 2, savedAt: "2026-08-24T10:01:00.000Z" }))

  const paths = resolveCodevalancheSessionSnapshotPaths(rootDir)
  assert.equal(JSON.parse(fs.readFileSync(paths.current, "utf8")).snapshot.revision, 2)
  assert.equal(JSON.parse(fs.readFileSync(paths.previous, "utf8")).snapshot.revision, 1)
})

// --------------------------------------------------------------------------
// Store: partial corruption
// --------------------------------------------------------------------------

test("a torn current.json falls back to previous and reports that it recovered", () => {
  const rootDir = tempRoot("torn")
  const store = createCodevalancheSessionSnapshotStore({ rootDir })
  store.save(sampleSnapshot())
  store.save(sampleSnapshot({ revision: 2, savedAt: "2026-08-24T10:01:00.000Z" }))

  const paths = resolveCodevalancheSessionSnapshotPaths(rootDir)
  const whole = fs.readFileSync(paths.current, "utf8")
  fs.writeFileSync(paths.current, whole.slice(0, Math.floor(whole.length / 2)), "utf8")

  const loaded = store.load()
  assert.equal(loaded.state, "recovered")
  assert.ok(loaded.state === "recovered")
  assert.equal(loaded.source, "previous")
  assert.equal(loaded.snapshot.revision, 1)
  assert.equal(loaded.reason, "current_unreadable")
})

test("a checksum mismatch is treated as corruption even when the JSON parses", () => {
  const rootDir = tempRoot("checksum")
  const store = createCodevalancheSessionSnapshotStore({ rootDir })
  store.save(sampleSnapshot())
  store.save(sampleSnapshot({ revision: 2, savedAt: "2026-08-24T10:01:00.000Z" }))

  const paths = resolveCodevalancheSessionSnapshotPaths(rootDir)
  const envelope = JSON.parse(fs.readFileSync(paths.current, "utf8"))
  envelope.snapshot.draft.body = "text nobody typed"
  fs.writeFileSync(paths.current, JSON.stringify(envelope), "utf8")

  const loaded = store.load()
  assert.equal(loaded.state, "recovered")
  assert.ok(loaded.state === "recovered")
  assert.equal(loaded.reason, "current_checksum_mismatch")
  assert.equal(loaded.snapshot.draft?.body, "half-written thought")
})

test("both generations unusable reports corrupt and never a silent empty session", () => {
  const rootDir = tempRoot("both-bad")
  const store = createCodevalancheSessionSnapshotStore({ rootDir })
  store.save(sampleSnapshot())
  store.save(sampleSnapshot({ revision: 2, savedAt: "2026-08-24T10:01:00.000Z" }))

  const paths = resolveCodevalancheSessionSnapshotPaths(rootDir)
  fs.writeFileSync(paths.current, "{ not json", "utf8")
  fs.writeFileSync(paths.previous, "{ also not json", "utf8")

  const loaded = store.load()
  assert.equal(loaded.state, "corrupt")
  assert.ok(loaded.state === "corrupt")
  assert.equal(loaded.reason, "current_unreadable")
  assert.equal(loaded.previousReason, "previous_unreadable")
})

test("a zero-length current.json (interrupted between create and write) recovers from previous", () => {
  const rootDir = tempRoot("zero-length")
  const store = createCodevalancheSessionSnapshotStore({ rootDir })
  store.save(sampleSnapshot())
  store.save(sampleSnapshot({ revision: 2, savedAt: "2026-08-24T10:01:00.000Z" }))

  const paths = resolveCodevalancheSessionSnapshotPaths(rootDir)
  fs.writeFileSync(paths.current, "", "utf8")

  const loaded = store.load()
  assert.equal(loaded.state, "recovered")
  assert.ok(loaded.state === "recovered")
  assert.equal(loaded.snapshot.revision, 1)
})

test("stray temp files from an interrupted write are never loaded as a session", () => {
  const rootDir = tempRoot("stray-temp")
  const store = createCodevalancheSessionSnapshotStore({ rootDir })
  store.save(sampleSnapshot())

  const paths = resolveCodevalancheSessionSnapshotPaths(rootDir)
  fs.writeFileSync(`${paths.current}.tmp.999.deadbeef`, "{}", "utf8")

  const loaded = store.load()
  assert.equal(loaded.state, "loaded")
  assert.ok(loaded.state === "loaded")
  assert.equal(loaded.snapshot.revision, 1)
})

// --------------------------------------------------------------------------
// Store: conflict
// --------------------------------------------------------------------------

test("a different writer at the same revision is a conflict, not a silent overwrite", () => {
  const rootDir = tempRoot("conflict")
  const store = createCodevalancheSessionSnapshotStore({ rootDir })
  store.save(sampleSnapshot({ revision: 4, writerId: "window-a" }))

  const result = store.save(sampleSnapshot({ revision: 4, writerId: "window-b" }))
  assert.equal(result.state, "conflict")
  assert.ok(result.state === "conflict")
  assert.equal(result.stored.writerId, "window-a")
  assert.equal(result.stored.revision, 4)

  // The stored session is untouched: the loser of the race lost nothing but its own write.
  const loaded = store.load()
  assert.ok(loaded.state === "loaded")
  assert.equal(loaded.snapshot.writerId, "window-a")
})

test("the same writer advancing its own revision is not a conflict", () => {
  const rootDir = tempRoot("same-writer")
  const store = createCodevalancheSessionSnapshotStore({ rootDir })
  store.save(sampleSnapshot({ revision: 4, writerId: "window-a" }))
  const result = store.save(sampleSnapshot({ revision: 5, writerId: "window-a" }))
  assert.equal(result.state, "saved")
})

test("a stale revision from the same writer is refused so a late flush cannot rewind the session", () => {
  const rootDir = tempRoot("stale")
  const store = createCodevalancheSessionSnapshotStore({ rootDir })
  store.save(sampleSnapshot({ revision: 5, writerId: "window-a" }))
  const result = store.save(sampleSnapshot({ revision: 4, writerId: "window-a" }))
  assert.equal(result.state, "stale")
  assert.ok(result.state === "stale")
  assert.equal(result.stored.revision, 5)
})

test("a newer writer may take over once its revision is genuinely ahead", () => {
  const rootDir = tempRoot("takeover")
  const store = createCodevalancheSessionSnapshotStore({ rootDir })
  store.save(sampleSnapshot({ revision: 4, writerId: "window-a" }))
  const shown = { writerId: "window-a", revision: 4 }
  assert.equal(store.save(sampleSnapshot({ revision: 4, writerId: "window-b" }), shown).state, "conflict")
  assert.equal(store.save(sampleSnapshot({ revision: 5, writerId: "window-b" }), shown).state, "saved")
})

test("another writer never takes over without naming the record it was shown, however far ahead it is", () => {
  const store = createCodevalancheSessionSnapshotStore({ rootDir: tempRoot("unclaimed") })
  store.save(sampleSnapshot({ revision: 4, writerId: "window-a" }))
  const next = sampleSnapshot({ revision: 40, writerId: "window-b" })
  for (const claim of [undefined, { writerId: "window-a", revision: 3 }, { writerId: "window-c", revision: 4 }]) {
    assert.equal(store.save(next, claim).state, "conflict")
  }
  const loaded = store.load()
  assert.ok(loaded.state === "loaded")
  assert.equal(loaded.snapshot.writerId, "window-a")
})

// --------------------------------------------------------------------------
// Store: failure reporting
// --------------------------------------------------------------------------

test("a save that cannot reach the disk reports failed and never claims it saved", () => {
  const rootDir = tempRoot("write-fail")
  const store = createCodevalancheSessionSnapshotStore({
    rootDir,
    writeJsonFileAtomic: () => {
      throw new Error("ENOSPC: no space left on device")
    },
  })
  const result = store.save(sampleSnapshot())
  assert.equal(result.state, "failed")
  assert.ok(result.state === "failed")
  assert.match(result.reason, /ENOSPC/u)
  assert.equal(store.load().state, "empty")
})

test("a snapshot whose identity cannot be trusted is refused at save time", () => {
  const store = createCodevalancheSessionSnapshotStore({ rootDir: tempRoot("bad-save") })
  const result = store.save({ ...sampleSnapshot(), revision: Number.NaN })
  assert.equal(result.state, "failed")
  assert.ok(result.state === "failed")
  assert.match(result.reason, /invalid_revision/u)
})

// --------------------------------------------------------------------------
// Profile scope
// --------------------------------------------------------------------------

test("a profile-scoped store reads another profile's session as absent and stamps its own tenant on writes", () => {
  const root = tempRoot("scope")
  const accountA = "acct-0123456789abcdef"
  const accountB = "acct-fedcba9876543210"
  const storeA = createCodevalancheSessionSnapshotStore({ rootDir: root, tenantId: accountA })
  const storeB = createCodevalancheSessionSnapshotStore({ rootDir: root, tenantId: accountB })
  const guest = createCodevalancheSessionSnapshotStore({ rootDir: root, tenantId: "local-dev" })

  // Account A saves; the body carried no tenant, the store stamped the active one.
  const saved = storeA.save(sampleSnapshot({ revision: 1 }))
  assert.equal(saved.state, "saved")
  const loadedA = storeA.load()
  assert.equal(loadedA.state, "loaded")
  if (loadedA.state !== "loaded") return
  assert.equal(loadedA.snapshot.tenantId, accountA)
  assert.equal(loadedA.snapshot.project?.workspaceId, "ws_1")

  // Account B and Guest see nothing: never another account's project pointer.
  assert.deepEqual(storeB.load(), { state: "empty" })
  assert.deepEqual(guest.load(), { state: "empty" })
  // An unscoped reader still sees the record (pre-profile behaviour is intact).
  assert.equal(createCodevalancheSessionSnapshotStore({ rootDir: root }).load().state, "loaded")

  // Account B saving is not a conflict with A's record, whatever the revisions
  // say: A's session rotates to the previous generation and A finds it again.
  const savedB = storeB.save(sampleSnapshot({
    revision: 1,
    writerId: "window-b",
    project: { workspaceId: "ws_b", workspaceRoot: "/tmp/b", label: "B" },
  }))
  assert.equal(savedB.state, "saved")
  const loadedB = storeB.load()
  assert.equal(loadedB.state, "loaded")
  if (loadedB.state !== "loaded") return
  assert.equal(loadedB.snapshot.project?.workspaceId, "ws_b")
  const recoveredA = storeA.load()
  assert.equal(recoveredA.state, "recovered")
  if (recoveredA.state !== "recovered") return
  assert.equal(recoveredA.snapshot.project?.workspaceId, "ws_1")
  assert.equal(recoveredA.reason, "current_missing")

  // A record written before profiles existed (no tenantId) belongs to Guest.
  const legacy = { ...sampleSnapshot({ revision: 7, writerId: "window-legacy" }) } as Record<string, unknown>
  delete legacy.tenantId
  createCodevalancheSessionSnapshotStore({ rootDir: root }).save(legacy as never, { writerId: "window-b", revision: 1 })
  const guestLoad = guest.load()
  assert.equal(guestLoad.state, "loaded")
  if (guestLoad.state !== "loaded") return
  assert.equal(guestLoad.snapshot.tenantId, null)
  // The legacy write rotated B (the current generation) to previous; A, which
  // was already in previous, is gone. Two generations hold two sessions.
  assert.equal(storeB.load().state, "recovered")
  assert.deepEqual(storeA.load(), { state: "empty" })
})
