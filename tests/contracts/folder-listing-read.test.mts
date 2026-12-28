import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { stripRustComments } from "../../scripts/contracts/wire-constant-readers.mjs"
import { FOLDER_LIST_LIMIT, FOLDER_GROUP_KINDS } from "../../lib/generated/contracts/wire-constants/wire-constants.ts"
import { readFolderListing } from "../../lib/codevalanche/workspace/readFolderListing.ts"

const item = { name: " Δ ", path: "/root/ Δ ", isGitRepository: true }
const read = (entries: unknown[], extra: object = {}) => readFolderListing({ ok: true, entries, path: "/root", ...extra })

test("folder fields and the native listing bound stay linked to the picker", () => {
  const native = stripRustComments(readFileSync(new URL("../../desktop/native/rust/codevalanche-projects/src/folders.rs", import.meta.url), "utf8"))
  const code = native.replace(/\s+/gu, "")
  assert.ok(code.includes('folders.push(reply::DesktopFolder{name,path:registry::path_text(&path),git})'))
  assert.ok(code.includes('Writer::<reply::BrowseFolders>::send(reply::DesktopFolders{ok:Yes,parent:parent.map(registry::path_text),group:machine_kind(&sample).into(),path:sample,entries:folders,})'))
  assert.ok(code.includes('Writer::<reply::BrowseFolders>::send(reply::FolderRefusal{ok:No,reason:reason.into(),message:message.into(),})'))
  assert.ok(code.includes('iffolders.len()>=FOLDER_LIST_LIMIT{break;'))
  assert.ok(code.includes('let[pc,mac,system]=FOLDER_GROUP_KINDS;'))
  assert.deepEqual(FOLDER_GROUP_KINDS, ["pc", "mac", "system"])
  assert.equal(FOLDER_LIST_LIMIT, 400)
  const rows = Array.from({ length: FOLDER_LIST_LIMIT }, (_, n) => ({ ...item, path: "/root/" + n }))
  assert.equal(read(rows).ok, true)
  assert.equal(read([...rows, item]).ok, false)
})

test("folder rows preserve names, path spelling, case, order and extra diagnostics", () => {
  const second = { ...item, path: "/root/ δ ", isGitRepository: false, note: "future" }
  const reply = read([item, null, { ...item, isGitRepository: 1 }, second], { parentPath: null, diagnostic: 3 })
  assert.ok(reply.ok)
  assert.deepEqual(reply.entries, [item, second])
  assert.equal(reply.incomplete, true)
  const complete = read([item], { incomplete: true })
  assert.ok(complete.ok)
  assert.equal(complete.incomplete, false)
  assert.equal(reply.parentPath, null)
  assert.equal(reply.diagnostic, 3)
})

test("valid empty lists stay distinct from unusable bodies and invalid entries", () => {
  assert.equal(read([]).ok, true)
  for (const extra of [{ entries: {} }, { ok: "true" }, { path: "" }, { error: "bad" }, { reason: "refused" }]) {
    assert.equal(read([], extra).ok, false)
  }
  for (const change of [{ name: "" }, { path: "\0" }, { isGitRepository: "false" }]) {
    assert.equal(read([{ ...item, ...change }]).ok, false)
  }
  const denied = { ok: false, reason: "unreadable", message: "detail" }
  assert.deepEqual(readFolderListing(denied), { ...denied, kind: "refused" })
  assert.equal(readFolderListing({ ...denied, message: 42 }).message, undefined)
})

test("both recognized headings and the legacy fallback keep navigation available", () => {
  for (const groupKind of FOLDER_GROUP_KINDS) {
    const reply = read([item], { groupKind, parentPath: "/" })
    assert.ok(reply.ok)
    assert.equal(reply.groupKind, groupKind)
    assert.equal(reply.parentPath, "/")
  }
  for (const extra of [{ groupLabel: "legacy" }, { groupKind: "future", parentPath: 2 }]) {
    const reply = read([item], extra)
    assert.ok(reply.ok)
    assert.deepEqual(reply.entries, [item])
    assert.equal(reply.groupKind, undefined)
    assert.equal(reply.parentPath, undefined)
  }
})
