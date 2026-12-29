import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { isEditorFileConflict, readEditorFile, readEditorFileWrite } from "../../lib/generated/contracts/workspace-routes/editor-file-replies.ts"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const path = "src/file.txt"
const base = { ok: true, path, workspace: { id: "ws" } }
const save = (body, ok = true) => readEditorFileWrite(body, ok, "ws", path, "save")

test("editor file replies follow native fields, operation order and path normalization", async () => {
  const { editorFileOutput, renderEditorFileReplies } = await import("../../scripts/contracts/generate-project-reads.mjs")
  const expected = renderEditorFileReplies(read)
  assert.equal(expected, read(editorFileOutput))
  for (const [file, fragment] of [
    ["files", "operation: op.into()"], ["files", "path: target"], ["files", 'content: read["content"]'],
    ["files_saved_text", "path: raw.into()"], ["files_tree", 'value.starts_with("./")'], ["http", 'body["code"]'],
  ]) {
    assert.throws(() => renderEditorFileReplies(name => name.endsWith("/" + file + ".rs")
      ? read(name).replaceAll(fragment, "changed") : read(name)), /Project read contract/u, fragment)
  }
  assert.notEqual(renderEditorFileReplies(name => read(name).replace('["duplicate", "rename", "delete"]',
    '["rename", "duplicate", "delete"]')), expected)
})

test("text reads keep the exact path and folder identity", () => {
  const body = { ok: true, path, content: "\ufeff🚀\r\n", agentCopy: "copy" }
  assert.deepEqual(readEditorFile(body, 200, path), { state: "text", content: body.content, agentCopy: "copy" })
  for (const change of [{ ok: false }, { path: "other" }, { path: null }, { path: "./" + path },
    { errorCode: "failed" }, { errorInfo: {} }, { statusCode: 503 }, { status: "failed" },
    { agentCopy: 1 }, { agentCopy: "" }, { content: "\ud800" }, { error: "bad" }]) {
    assert.equal(readEditorFile({ ...body, ...change }, 200, path), null)
  }
  assert.equal(readEditorFile(body, 503, path), null)
})

test("only file-not-found signals a missing file", () => {
  const gone = { ok: false, code: "workspace_file_not_found" }
  assert.deepEqual(readEditorFile(gone, 404, path), { state: "absent" })
  assert.equal(readEditorFile(gone, 500, path), null)
  for (const body of [null, {}, { ...gone, ok: true }, { ...gone, code: "workspace_not_found" }]) {
    assert.equal(readEditorFile(body, 404, path), null)
  }
})

test("unsupported text carries the native reason and a byte count", () => {
  const body = { ok: false, code: "workspace_file_unsupported", sizeBytes: 0, kind: "binary" }
  for (const kind of ["binary", "not_utf8", "too_large"]) {
    assert.deepEqual(readEditorFile({ ...body, kind }, 422, path), { state: "unsupported", sizeBytes: 0, kind })
  }
  for (const change of [{ kind: "text" }, { sizeBytes: -1 }, { sizeBytes: 0.1 }, { sizeBytes: 2 ** 53 }, { ok: true }, { code: "other" }]) {
    assert.equal(readEditorFile({ ...body, ...change }, 422, path), null)
  }
})

test("save and save-copy confirm the workspace and unmodified request path", () => {
  assert.deepEqual(save(base), { path, content: undefined })
  const raw = "./src\\file.txt"
  const content = "\ufeffline\r\n"
  assert.deepEqual(readEditorFileWrite({ ...base, path: raw, content }, true, "ws", raw, "save"), { path: raw, content })
  assert.equal(readEditorFileWrite(base, true, "ws", raw, "save"), null)
  for (const change of [{ content: null }, { content: 1 }, { operation: "delete" }, { agentCopy: "copy" }]) {
    assert.equal(save({ ...base, ...change }), null)
  }
})

test("conflicts require matching HTTP status and an unsuccessful envelope", () => {
  const body = { ok: false, code: "workspace_file_conflict" }
  assert.equal(isEditorFileConflict(body, 409), true)
  assert.equal(isEditorFileConflict(body, 400), false)
  assert.equal(isEditorFileConflict({ ...body, ok: true }, 409), false)
  assert.equal(isEditorFileConflict({ ...body, code: "other" }, 409), false)
})

for (const action of ["save", "create", "rename", "duplicate", "delete"]) {
  test("file " + action + " accepts only its own successful receipt", () => {
    const body = { ...base, content: action === "delete" ? null : "text",
      ...(["save", "create"].includes(action) ? {} : { operation: action }) }
    const write = (value, ok = true) => readEditorFileWrite(value, ok, "ws", path, action)
    assert.equal(write(body)?.path, path)
    assert.equal(write(body, false), null)
    for (const change of [{ ok: "true" }, { ok: false }, { error: "bad" }, { code: "bad" },
      { errorCode: "failed" }, { errorInfo: {} }, { statusCode: 503 }, { status: "failed" },
      { workspace: { id: "ws2" } }, { workspace: null }, { path: "other" }, { path: true }, { content: [] },
      { operation: action === "delete" ? "rename" : "delete" }]) assert.equal(write({ ...body, ...change }), null)
    if (action !== "save") {
      assert.equal(readEditorFileWrite(body, true, "ws", "././src\\//file.txt", action)?.path, path)
      assert.equal(write({ ...body, content: undefined }), null)
    }
    if (action === "delete") assert.equal(write({ ...body, content: "x" }), null)
    if (action === "rename" || action === "duplicate") assert.equal(write({ ...body, content: null })?.path, path)
  })
}
