import { ArtifactDocument, ArtifactList } from "../../lib/generated/contracts/workspace-routes/artifact-replies.ts"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { stripRustComments } from "../../scripts/contracts/wire-constant-readers.mjs"
import { readWorkspaceArtifactDocument, readWorkspaceArtifactList } from "../../lib/codevalanche/workspace/readWorkspaceArtifacts.ts"
import { artifactKind, projectWorkspaceArtifacts } from "../../lib/codevalanche/workspace/workspaceArtifactsModel.ts"

const base = { ok: true, workspaceId: "w" }
const row = { path: "a/file.md", agent: "", conversationId: "c", createdAt: "", missing: false, modifiedAt: null, size: 12 }
const copy = { ...row, fromAgentCopy: true }
const doc = { path: row.path, title: "file.md", missing: false, modifiedAt: null, kind: "markdown", content: "a" }
const list = (documents: unknown[], extra = {}) => readWorkspaceArtifactList({ ...base, documents, ...extra }, "w")
const read = (document: unknown, path = row.path, extra = {}) => readWorkspaceArtifactDocument({ ...base, document, ...extra }, "w", path)

test("native reply identities and file extensions agree with the workspace readers", () => {
  const native = stripRustComments(readFileSync(new URL("../../desktop/src-tauri/src/native_route_extensions/artifacts.rs", import.meta.url), "utf8"))
  const catalog = { ...base, documents: [row, copy], canOpenExternally: true }
  assert.deepEqual(ArtifactList.parse(catalog), catalog)
  assert.deepEqual(readWorkspaceArtifactList(catalog, "w")?.documents, [row, copy])
  const file = { ...base, document: { ...doc, size: 12 }, canOpenExternally: false }
  assert.deepEqual(ArtifactDocument.parse(file), file)
  assert.deepEqual(readWorkspaceArtifactDocument(file, "w", row.path), file.document)
  assert.equal(ArtifactDocument.safeParse({ ...file, document: doc }).success, false)
  assert.equal(ArtifactList.safeParse({ ...catalog, canOpenExternally: 1 }).success, false)
  const names = new Map(Array.from(native.matchAll(/Kind::(\w+)\s*=>\s*"(\w+)"/gu), match => [match[1], match[2]] as const))
  const kinds = new Set<string>()
  for (const group of native.matchAll(/((?:"\w+"\s*\|?\s*)+) => Kind::(\w+),/gu)) {
    const kind = names.get(group[2])
    assert.ok(kind)
    kinds.add(kind)
    for (const ext of group[1]!.matchAll(/"(\w+)"/gu)) assert.equal(artifactKind("a." + ext[1]), kind)
  }
  assert.equal(kinds.size, 6)
})

test("bad rows leave both the project file and its distinct copies usable", () => {
  const next = { ...copy, conversationId: "other", future: "kept" }
  const pages = [{ pageId: "p" }], boards = [{ boardId: "b" }]
  const result = list([row, null, copy, { ...row, path: 4 }, next], { pages, boards, canOpenExternally: true })
  assert.ok(result?.incomplete)
  assert.deepEqual(result.documents, [row, copy, next])
  assert.equal(projectWorkspaceArtifacts(result.documents, "c").length, 3)
  assert.deepEqual(result.pages, pages)
  assert.deepEqual(result.boards, boards)
  assert.equal(result.canOpenExternally, true)
})

test("an unreadable list is distinct from an empty list and an unknown capability cannot enable opening", () => {
  for (const bad of [null, { ...copy, conversationId: "" }, { ...row, fromAgentCopy: "false" }, { ...row, size: -1 },
    { ...row, size: 1.5 }, { ...row, size: 2 ** 53 }, { ...row, createdAt: 0 }, { ...row, agent: null },
    { ...row, missing: "false" }, { ...row, modifiedAt: false }, { ...row, path: "../a.md" }, { ...row, path: "a.xyz" }]) {
    const broken = list([bad])
    assert.ok(broken?.incomplete)
    assert.deepEqual(broken.documents, [])
  }
  assert.deepEqual(list([{ ...row, path: "./a\\file.md" }])?.documents, [row])
  assert.equal(list([])?.incomplete, false)
  assert.equal(list([row])?.canOpenExternally, false)
  assert.equal(list([row], { canOpenExternally: 1 })?.canOpenExternally, false)
  assert.equal(list([row], { canOpenExternally: 1 })?.incomplete, true)
  assert.equal(list([{ ...row, missing: true, size: 0, conversationId: "" }])?.incomplete, false)
})

test("a refusal or the wrong workspace or path cannot replace a previous read", () => {
  for (const change of [{ ok: false }, { ok: 1 }, { error: "failed" }, { workspaceId: "other" }]) {
    assert.equal(list([row], change), null)
    assert.equal(read(doc, row.path, change), null)
  }
  assert.equal(read(doc, "other.md"), null)
  assert.equal(readWorkspaceArtifactList({ ...base, documents: {} }, "w"), null)
})

test("legacy text, binary, missing and unreadable content follow the native fallbacks", () => {
  assert.deepEqual(read(doc), doc)
  for (const [path, kind] of [["a.png", "image"], ["a.pdf", "external"], ["a.CSV", "table"], ["a.txt", "text"], ["a.htm", "html"]] as const) {
    for (const missing of [true, false]) {
      const file = { ...doc, path, kind, missing, content: null, size: 7, modifiedAt: "earlier" }
      assert.deepEqual(read(file, path), file)
    }
  }
  const html = { ...doc, kind: "html", path: "report.html" }
  assert.deepEqual(read(html, html.path), html)
  assert.equal(read({ ...html, html: "a" }, html.path)?.html, "a")
})

test("content, metadata, kind and path must describe the same document", () => {
  for (const patch of [{ missing: true }, { kind: "html" }, { title: {} }, { content: [] }, { html: "x" },
    { modifiedAt: 1 }, { size: -1 }, { missing: "false" }, { kind: "future" }]) assert.equal(read({ ...doc, ...patch }), null)
  for (const path of ["../a.md", "a.pdf", "a.svg", "a.unknown"]) assert.equal(read({ ...doc, path, kind: artifactKind(path) }, path), null)
  assert.equal(read({ ...doc, kind: "html", path: "a.htm", html: true }, "a.htm"), null)
})
