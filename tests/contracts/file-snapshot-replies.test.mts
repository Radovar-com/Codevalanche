import assert from "node:assert/strict"
import test from "node:test"
import { fileReply } from "../../lib/generated/contracts/workspace-routes/file-snapshot-replies.ts"
import { readSnapshotRestoreReply } from "../../lib/codevalanche/workspace/schemas/history.ts"
import { readIgnoredFolderReply } from "../../lib/codevalanche/workspace/schemas/workspaceTree.ts"

const change = { path: "a", changeType: "deleted", previousLineCount: 1, nextLineCount: 0, lineDelta: -1 }
const summary = { id: "s", workspaceId: "ws", source: "file_save", actor: "user", summary: "save",
  fileCount: 1, changedPaths: ["a"], createdAt: "now" }
const detail = { ...summary, files: [{ ...change, content: null }] }

test("a snapshot detail requires changedPaths and files", () => {
  const read = (snapshot: unknown) => fileReply.Detail.body.safeParse({ ok: true, snapshot }).success
  assert.ok(read(detail))
  assert.equal(read(summary), false)
  const { changedPaths, ...rest } = detail
  for (const bad of [{ ...rest, paths: changedPaths }, { ...rest, changedPaths: "a" }]) {
    assert.equal(read(bad), false)
  }
})

test("historical restore reports retain readable checks without claiming success", () => {
  const recoveryReport = { operation: "snapshot-restore", result: "full", completedIntendedScope: true,
    surfaces: [{ surface: "filesystem", state: "verified" }] }
  assert.equal(readSnapshotRestoreReply({ ok: true, result: { recoveryReport } }).result?.verified, true)
  const file = { path: "a", verified: true }
  const result = readSnapshotRestoreReply({ ok: false, result: { recoveryReport, fileChecks: [null, file] } })
  assert.equal(result.ok, false)
  assert.deepEqual(result.result, { verified: false, fileChecks: [file] })
  assert.equal(fileReply.Reviewed.status, 200)
})

test("a partial legacy folder retains its readable file and marks the listing incomplete", () => {
  const row = { path: "src/a", name: "a", kind: "file", diagnostic: 1 }
  const folder = { entries: [row, null] }
  const result = readIgnoredFolderReply({ ok: true, folder }, "src")
  assert.deepEqual(result?.folder.entries, [row])
  assert.equal(result?.folder.truncated, true)
  assert.equal(readIgnoredFolderReply({ ok: true, folder: { ...folder, path: "other" } }, "src"), null)
})

test("file replies distinguish templates, empty content, omitted text and binary moves", () => {
  const workspace = { id: "ws" }
  const base = { ok: true, path: "a", workspace }
  assert.equal(fileReply.Created.status, 201)
  assert.ok(fileReply.Templates.body.safeParse({ ok: true, workspaceId: "ws", templates: [] }).success)
  assert.ok(fileReply.Text.body.safeParse({ ...base, content: "", agentCopy: null }).success)
  assert.ok(fileReply.Saved.body.safeParse(base).success)
  assert.equal(fileReply.Saved.body.safeParse({ ...base, content: null }).success, false)
  assert.ok(fileReply.Operated.body.safeParse({ ...base, operation: "rename", content: null,
    fileChanges: [change], createdAt: "now" }).success)
})
