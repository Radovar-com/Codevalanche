import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { captureCheckoutStamp } from "./installer-capture-witness.ts"
import { k4OfflineWitness } from "./k4-offline-witness.ts"

const startingCapture = Buffer.from("synthetic start screenshot")
const conversationCapture = Buffer.from("synthetic conversation screenshot")
const sha256 = "a".repeat(64)

function sample(pid, runId, startedAt) {
  return {
    pid, runId, startedAt, exeSha256: sha256,
    pulse: { testMode: true, pid, runId, version: "1.1.77+12", homeReadyAtEpochMs: startedAt + 100 },
    selection: {
      workspaceId: "workspace", conversationId: "conversation",
      sidebarWorkspaceId: "workspace", sidebarConversationId: "conversation", sidebarCurrent: "page",
    },
  }
}

const record = (before, after) => k4OfflineWitness(before, after, startingCapture, conversationCapture)

test("K4 records two matched ready pulses, the restored selection and both capture digests", () => {
  const before = sample(12, "stacheta-before", 100)
  const after = sample(14, "stacheta-after", 500)
  const result = record(before, after)
  assert.equal(result.networkBoundary, "application-proxy-cut")
  assert.deepEqual(result.before, before)
  assert.deepEqual(result.after, after)
  assert.deepEqual(result.captures, {
    startup: {
      file: "capturi-maintainer/K4-fara-retea-pornire.png",
      sha256: createHash("sha256").update(startingCapture).digest("hex"),
    },
    conversation: {
      file: "capturi-maintainer/K4-fara-retea-conversatie.png",
      sha256: createHash("sha256").update(conversationCapture).digest("hex"),
    },
  })
})

test("K4 rejects a ready pulse belonging to a different instance", () => {
  const before = sample(12, "stacheta-before", 100)
  const after = sample(14, "stacheta-after", 500)
  after.pulse.runId = before.runId
  assert.throws(() => record(before, after), /K4 readiness does not match/u)
})

test("K4 requires a different launch and the same executable after restart", () => {
  const before = sample(12, "stacheta-before", 100)
  assert.throws(() => record(before, before), /K4 restart was not observed/u)
  const after = { ...sample(14, "stacheta-after", 500), exeSha256: "c".repeat(64) }
  assert.throws(() => record(before, after), /K4 executable changed/u)
})

test("K4 rejects a sidebar row that differs from the reopened conversation", () => {
  const before = sample(12, "stacheta-before", 100)
  const after = sample(14, "stacheta-after", 500)
  after.selection.sidebarConversationId = "different-row"
  assert.throws(() => record(before, after), /K4 conversation selection changed/u)
})

test("K4 preserves a missing native home-ready timestamp as unknown", () => {
  const before = sample(12, "stacheta-before", 100)
  const after = sample(14, "stacheta-after", 500)
  after.pulse.homeReadyAtEpochMs = null
  assert.equal(record(before, after).after.pulse.homeReadyAtEpochMs, null)
})

test("K4 stamps the exact clean checkout and refuses later uncommitted input", t => {
  const temp = realpathSync(tmpdir())
  const root = mkdtempSync(path.join(temp, "cv-k4-source-"))
  t.after(() => {
    assert.equal(path.relative(temp, path.dirname(realpathSync(root))), "")
    rmSync(root, { recursive: true })
  })
  const git = (...args) => execFileSync("git", args, { cwd: root, windowsHide: true, encoding: "utf8" }).trim()
  git("init", "-q")
  git("-c", "user.name=QA Fixture", "-c", "user.email=qa@example.invalid",
    "-c", "core.hooksPath=.no-hooks", "commit", "--allow-empty", "--no-gpg-sign", "-qm", "fixture")
  const stamp = captureCheckoutStamp(root)
  assert.equal(stamp.commit, git("rev-parse", "HEAD"))
  assert.equal(stamp.clean, true)
  assert.ok(Number.isSafeInteger(stamp.checkedAt))
  writeFileSync(path.join(root, "local-change.ts"), "synthetic")
  assert.throws(() => captureCheckoutStamp(root), /capture_checkout_dirty/u)
})
