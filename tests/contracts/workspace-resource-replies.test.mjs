import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { readStudioFilesSelection as files, readStudioPanelStatus as panels } from "../../app/studio/_components/studioWorkspaceResourceReplies.ts"

const url = "/api/codevalanche/workspaces/ws/studio-files"
const panelUrl = "/api/codevalanche/workspaces/ws/studio-panels"
const row = { path: "a", name: "a", kind: "file", size: 3 }
const details = { tree: [row], selectedPath: "a", selectedFileContent: "", selectedFileUnsupported: null }
const read = (updates = {}, path = url) => files({ ok: true, details: { ...details, ...updates } }, path)
const clear = { journalStatus: "clear", interruptedMutation: false, runId: null, fileCount: 0, files: [] }
const file = { relativePath: "a", action: "write" }
const present = { journalStatus: "present", interruptedMutation: true, runId: "run", fileCount: 1, files: [file] }
const panel = (status = clear, updates = {}) => panels({ ok: true, panels: {
  latestWorkspaceSnapshotId: "s", workspaceDurability: status, ...updates,
} }, panelUrl)

test("tree boundaries and interrupted mutations follow native responses", async () => {
  const native = file => readFileSync(new URL("../../desktop/native/rust/codevalanche-projects/src/" + file + ".rs", import.meta.url), "utf8")
  const owner = native("studio")
  assert.ok(owner.includes('details["tree"] = tree;'))
  assert.ok(owner.includes('details["selectedFileContent"] = read["content"].take();'))
  const tree = native("files_tree")
  const { renderTreeLimits, treeLimitsOutput } = await import("../../scripts/contracts/generate-project-reads.mjs")
  const expected = readFileSync(new URL("../../" + treeLimitsOutput, import.meta.url), "utf8").replaceAll("\r", "")
  const sources = update => file => file.endsWith("/studio.rs") ? owner : update
  assert.equal(renderTreeLimits(sources(tree)), expected)
  assert.notEqual(renderTreeLimits(sources(tree.replace("depth + 1 >= 12", "depth + 1 >= 9"))), expected)
  assert.throws(() => renderTreeLimits(sources(tree.replace("depth + 1 >= 12", "depth >= 12"))))
  assert.ok(tree.includes("children: is_dir.then(|| Rows(Value::Array(Vec::new()))),"))
  const status = native("studio_panels")
  assert.ok(status.includes('let interrupted = journal["status"] != "clear" || native_unavailable(&rust);'))
  assert.ok(native("compare/replies").includes("count: files.len(),"))
  assert.ok(status.includes('["write", "delete"].contains('))
})

test("empty, absent and unsupported are distinct from invalid replies", () => {
  assert.equal(read()?.selectedFileContent, "")
  assert.deepEqual(read({ tree: [], selectedPath: null, selectedFileContent: null })?.tree, [])
  assert.equal(read({ selectedFileContent: null })?.selectedPath, "a")
  for (const kind of ["binary", "not_utf8", "too_large"]) {
    const unsupported = { kind, sizeBytes: 12, diagnostic: 3 }
    assert.deepEqual(read({ selectedFileContent: null, selectedFileUnsupported: unsupported })?.selectedFileUnsupported, unsupported)
    assert.equal(read({ selectedFileUnsupported: unsupported }), null)
  }
  for (const extra of [{ errorCode: "failed" }, { errorInfo: {} }, { statusCode: 503 }, { status: "failed" }]) {
    assert.equal(files({ ok: true, details, ...extra }, url), null)
    assert.equal(panels({ ok: true, panels: { workspaceDurability: clear, latestWorkspaceSnapshotId: "s" }, ...extra }, panelUrl), null)
  }
  for (const bad of [null, [], { ok: true }, { ok: "true", details }, { ok: true, error: "bad", details }]) {
    assert.equal(files(bad, url), null)
  }
  for (const change of [{ tree: [null] }, { tree: {} }, { selectedPath: null }, { selectedFileContent: false },
    { latestReviewRunId: 7 }, { selectedFileContent: null, selectedFileUnsupported: { kind: "binary", sizeBytes: -1 } }]) {
    assert.equal(read(change), null)
  }
})

test("partial trees preserve valid neighbors, diagnostics and incompleteness", () => {
  const child = { kind: "file", name: "b", path: "src/b", diagnostic: 12 }
  const folder = { kind: "directory", name: "src", path: "src", children: [null, child, child, { ...row, path: "a" }] }
  const result = read({ tree: [row, null, folder, { ...row, name: "c", path: "c", children: [] }] })
  assert.equal(result?.treeTruncated, true)
  assert.deepEqual(result.tree, [row, { ...folder, children: [child], truncated: true }])
  assert.equal(read({ treeTruncated: "false" })?.treeTruncated, true)
  assert.equal(read({ tree: [{ kind: "directory", name: "logs", path: "logs", ignored: true }] })?.treeTruncated, false)
  assert.equal(folder.children.length, 4)
})

test("tree walk stops at the native directory depth", () => {
  function folder(depth) {
    return { kind: "directory", name: "d", path: Array(depth).fill("d").join("/"), children: depth < 15 ? [folder(depth + 1)] : [] }
  }
  const result = read({ tree: [folder(1)] })
  assert.equal(result.treeTruncated, true)
  let current = result.tree[0]
  for (let depth = 1; depth < 12; depth++) current = current.children[0]
  assert.deepEqual(current.children, [])
  assert.equal(current.truncated, true)
})

test("selection keeps exact spelling and a missing agent copy may fall back to the project", () => {
  const selected = url + "?path=%20a&agentConversationId=agent"
  assert.equal(read({}, selected), null)
  assert.equal(read({ selectedPath: " a" }, selected)?.agentCopy, null)
  assert.equal(read({ selectedPath: " a", agentCopy: "agent" }, selected)?.agentCopy, "agent")
  assert.equal(read({ selectedPath: " a", agentCopy: "other" }, selected), null)
  assert.equal(read({ intakeReport: { workspaceId: "different" } }), null)
  assert.equal(read({ latestReviewCompare: { workspaceId: "different" } }), null)
})

test("panels distinguish a verified clear status from a damaged answer", () => {
  assert.deepEqual(panel()?.workspaceDurability, clear)
  assert.deepEqual(panel(present)?.workspaceDurability, present)
  for (const journalStatus of ["unavailable", "corrupt"]) {
    assert.equal(panel({ ...clear, journalStatus, interruptedMutation: true })?.workspaceDurability.journalStatus, journalStatus)
  }
  for (const bad of [null, { ok: true, panels: [] }, { ok: true, panels: {} }, { ok: true, panels: { workspaceDurability: clear } }]) {
    assert.equal(panels(bad, panelUrl), null)
  }
  for (const bad of [{ ...clear, interruptedMutation: true }, { ...present, journalStatus: "clear", interruptedMutation: false },
    { ...present, fileCount: 2 }, { ...present, runId: null }, { ...present, files: [null] },
    { ...present, files: [{ ...file, action: "move" }] }, { ...present, files: [{ ...file, relativePath: "" }] }]) {
    assert.equal(panel(bad), null)
  }
  assert.equal(panel(clear, { latestWorkspaceSnapshotId: null })?.latestWorkspaceSnapshotId, null)
  assert.equal(panel(clear, { latestWorkspaceSnapshotId: true }), null)
  assert.equal(panel(clear, { previewSession: { workspaceId: "other" } }), null)
  assert.equal(panel(clear, { activityLedgerReport: [] }), null)
})
