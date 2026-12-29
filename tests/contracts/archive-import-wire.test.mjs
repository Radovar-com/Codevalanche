import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { archiveImportWire, renderArchiveImport, wireOutput } from "../../scripts/contracts/archive-import-wire.mjs"
import { archiveImport, archiveImportQuery, acceptsArchiveImport } from "../../lib/generated/contracts/import-source/archive-import.ts"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const root = "desktop/native/rust/codevalanche-conversations/src/"
const catalog = "desktop/native/rust/codevalanche-native-host/src/archive_conversations"

test("archive and import receipts require the original response status including on reads", () => {
  const { operations } = archiveImportWire(read)
  assert.equal(Object.keys(operations).length, 12)
  assert.equal(renderArchiveImport(read), read(wireOutput))
  for (const [id, native] of Object.entries(operations)) {
    assert.equal(archiveImport[id].path, native.path)
    assert.equal(archiveImport[id].method, native.method)
    assert.ok(acceptsArchiveImport(id, { ok: true, status: 200 }))
    assert.ok(acceptsArchiveImport(id, {}))
    for (const status of [null, 0, 201, 202, 204, 206, 400, 409, 413, 500, 503]) {
      assert.equal(acceptsArchiveImport(id, { ok: true, status }), false)
    }
    assert.equal(acceptsArchiveImport(id, { ok: false, status: 200 }), false)
  }
  assert.notEqual(archiveImport.ArchiveProjects.method, archiveImport.ArchiveRemove.method)
  assert.equal(archiveImport.ArchiveProjects.path, archiveImport.ArchiveRemove.path)
})

test("archive and provenance query encoding preserves cursor bytes and scalar identities", () => {
  assert.equal(archiveImportQuery("ArchiveCatalog", { limit: "200", details: "1", cursor: "a +/=" }),
    archiveImport.ArchiveCatalog.path + "?limit=200&details=1&cursor=a%20%2B%2F%3D")
  assert.equal(archiveImportQuery("ImportConversation", { workspaceId: "a b", conversationId: "a#&", checkUpstream: "1" }),
    archiveImport.ImportConversation.path + "?workspaceId=a%20b&conversationId=a%23%26&checkUpstream=1")
})

test("nullable receipts stay distinct from omitted fields and retain isolated UTF-16", () => {
  const response = archiveImport.ImportSync.response
  const result = { outcome: "not_imported", messagesImported: 0, trackingConversationId: "\ud800",
    forkedConversationId: null, forkedTitle: null, error: "refused" }
  assert.deepEqual(response.parse({ ok: true, result }).result, result)
  for (const key of Object.keys(result)) {
    const changed = { ...result }
    delete changed[key]
    assert.equal(response.safeParse({ ok: true, result: changed }).success, false, key)
  }
  assert.ok(archiveImport.ImportConversation.response.safeParse({ ok: true, provenance: null }).success)
  assert.equal(archiveImport.ImportConversation.response.safeParse({ ok: true }).success, false)
  assert.equal(archiveImport.ArchiveCatalog.response.safeParse({ ok: true, entries: [], failedWorkspaceIds: [] }).success, false)
  assert.ok(archiveImport.ImportSources.response.safeParse({ ok: true, manualT3: true, t3Preview: null, sources: [] }).success)
})

test("catalog restart and body validation preserve distinct error envelopes", () => {
  const failure = archiveImport.ArchiveCatalog.failure
  const restart = { ok: false, errorCode: "archive_catalog_restart_required", error: "restart" }
  assert.deepEqual(failure.parse(restart), restart)
  const invalid = { ok: false, errorCode: "archive_catalog_query_invalid", error: "invalid" }
  const issue = { code: "too_big", path: ["cursor"], message: "too long" }
  const full = { ...invalid, issues: [issue] }
  assert.deepEqual(failure.parse(full), full)
  assert.equal(failure.safeParse(invalid).success, false)
  for (const issues of [false, null, [], [null], [{ ...issue, path: 3 }], [{ code: "x", path: [] }]]) {
    assert.equal(failure.safeParse({ ...invalid, issues }).success, false)
  }
  assert.equal(failure.safeParse({ ...invalid, _unexpected: [issue] }).success, false)
  assert.equal(failure.safeParse({ ...restart, issues: [issue] }).success, false)
  const unknown = { ...restart, errorCode: "future_catalog_error" }
  assert.deepEqual(failure.parse(unknown), unknown)
  for (const deletion of [archiveImport.ArchiveRemove, archiveImport.ArchiveDelete]) {
    assert.equal(deletion.failure.safeParse({ ok: false, errorCode: "x", error: "bad", issues: [null] }).success, false)
  }
  // An explicitly damaged preview cannot silently become the ordinary source list.
  const list = { ok: true, manualT3: true, sources: [] }
  assert.deepEqual(archiveImport.ImportSources.response.parse(list), list)
  assert.equal(archiveImport.ImportSources.response.safeParse({ ...list, t3Preview: false }).success, false)
  assert.ok(archiveImport.ArchiveDelete.failure.safeParse({ ok: false, errorCode: "archive_delete_invalid" }).success)
  assert.equal(archiveImport.ImportSync.failure.safeParse({ ok: false, errorCode: "archive_delete_invalid" }).success, false)
  assert.equal(archiveImport.ImportFile.failure.safeParse({ ok: false, error: "bad", issues: [null] }).success, false)
})

test("archive and import generator follows every writer name and operation", () => {
  const expected = read(wireOutput)
  const { operations, records } = archiveImportWire(read)
  function changed(file, before, after) {
    const original = read(file)
    const replacement = original.replaceAll(before, after)
    assert.notEqual(replacement, original, before)
    let actual
    try { actual = renderArchiveImport(name => name === file ? replacement : read(name)) }
    catch (error) { assert.match(error.message, /^Import contract:/u); return }
    assert.notEqual(actual, expected, before)
  }
  for (const [id, { method, path }] of Object.entries(operations)) {
    if (id === "ArchiveCatalog") {
      changed("desktop/src-tauri/src/native_route_archive_conversations.rs", path, path + "/different")
      changed(catalog + "/wire.rs", "PAGE_STATUS: u16 = 200", "PAGE_STATUS: u16 = 206")
    } else {
      changed(root + "imports/wire/operations.rs", id + ', "' + method + '"', id + ', "PATCH"')
      const owner = id.startsWith("Archive") ? "archive" : "imports"
      changed(root + owner + "/http.rs", "Writer::<wire::" + id + ">::send", "untyped")
    }
  }
  for (const [name, fields] of records) {
    const file = name.startsWith("Catalog") ? catalog + "/wire.rs" : root + "imports/wire/records.rs"
    const source = read(file)
    const start = source.search(new RegExp("!\\(" + name + "(?:<| )", "u"))
    assert.ok(start >= 0, name)
    for (const { key } of fields) {
      const match = '=> "' + key + '"'
      const before = source.slice(start, source.indexOf(match, start) + match.length)
      assert.ok(before.endsWith(match))
      changed(file, before, before.replace(match, '=> "_unexpected"'))
    }
  }
})
