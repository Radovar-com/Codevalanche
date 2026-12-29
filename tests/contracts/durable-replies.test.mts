import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { inspectStudioDraftWrite, type StudioComposerDraftConflict } from "../../app/studio/_components/containers/studioDraftWriteOutcome.ts"
import { StudioUiComposerDraftSchema, type StudioUiComposerDraft } from "../../lib/codevalanche/studio/studioUiStateDocument.ts"
import { confirmsStudioSidebarSave, readStudioAppUiStateReply, readStudioDraftsReply } from "../../lib/codevalanche/studio/studioUiStateDocument.ts"

const doc = { schemaVersion: 1, tenantId: "test", userId: "reader", updatedAt: "2026-01-01T00:00:00Z" }
const sidebar = { ok: true, studioUiState: { ...doc, sidebarOrganizerState: "{}" } }

test("sidebar reads distinguish first launch and a malformed reply and saves require the echoed value", () => {
  assert.equal(readStudioAppUiStateReply({ ok: true, studioUiState: doc })?.userId, "reader")
  assert.equal(readStudioAppUiStateReply(sidebar)?.sidebarOrganizerState, "{}")
  assert.equal(confirmsStudioSidebarSave(sidebar, "{}"), true)
  assert.equal(confirmsStudioSidebarSave(sidebar, null), false)
  assert.equal(confirmsStudioSidebarSave({ ok: true, studioUiState: { sidebarOrganizerState: null } }, null), true)
  for (const change of [{ ok: false }, { code: "busy" }, { error: "busy" }, { studioUiState: null }]) {
    const reply = { ...sidebar, ...change }
    assert.equal(readStudioAppUiStateReply(reply), null)
    assert.equal(confirmsStudioSidebarSave(reply, "{}"), false)
  }
})

test("durable drafts preserve neighboring rows while verifying an explicit project identity", () => {
  const valid = { body: "saved" }
  const reply = { ok: true, composerDrafts: { first: null, second: valid } }
  assert.deepEqual(readStudioDraftsReply(reply, "w")?.composerDrafts.second, valid)
  assert.deepEqual(readStudioDraftsReply({ ...reply, workspaceId: "w" }, "w")?.composerDrafts.second, valid)
  for (const change of [{ workspaceId: "other" }, { ok: 1 }, { error: "busy" }, { code: "busy" }, { composerDrafts: [] }]) {
    assert.equal(readStudioDraftsReply({ ...reply, ...change }, "w"), null)
  }
})

const draft = StudioUiComposerDraftSchema.parse({ body: "saved", updatedAt: "2026-01-02T00:00:00.000Z" })
const next = { ...draft, body: "newer", updatedAt: "2026-01-02T00:00:01.000Z" }
const file = { id: "f", batchId: "b", localId: "l", kind: "document" as const, sizeBytes: 1, mimeType: "text/plain", fileName: "note.txt" }
const receipt = { ok: true, workspaceId: "w", composerDrafts: { p: draft }, draftRevision: "draft:1" }
const conflict = { ok: false, code: "studio_composer_draft_conflict", currentDraft: next, draftRevision: "draft:2" }
async function inspect(raw: unknown, own: StudioUiComposerDraft | null = draft, status = 200, id = "p", move = false, stale = false) {
  const key = JSON.stringify(["w", id])
  const draftConflicts = new Map<string, StudioComposerDraftConflict>()
  const draftBaseRevisions = new Map<string, string | null>([[key, "draft:0"]])
  const unconfirmedDraftWrites = new Map([[key, { draft: stale ? next : own }]])
  const state = { draftConflicts, draftBaseRevisions, unconfirmedDraftWrites }
  const result = await inspectStudioDraftWrite(state, Response.json(raw, { status }), id, own, key, move)
  return { result, revision: draftBaseRevisions.get(key), conflict: draftConflicts.get(key) }
}
const failed = { result: "failed", revision: "draft:0", conflict: undefined }

test("draft write receipts match native PATCH, conflict details and attachment bounds", () => {
  const source = (name: string) => readFileSync(new URL("../../desktop/native/rust/codevalanche-projects/src/" + name + ".rs", import.meta.url), "utf8")
  const rust = source("studio_ui").replace(/\s+/gu, "")
  const http = source("http").replace(/\s+/gu, "")
  const writer = source("studio_ui_reply").split("#[test]")[0]!.replace(/\s+/gu, "")
  for (const fragment of [
    'record!(Drafts{ok:Flag<true>=>"ok",workspace:WorkspaceId=>"workspaceId",drafts:Document=>"composerDrafts",}',
    'optional{revision:Option<String>=>"draftRevision",', 'moved:Flag<true>=>"waitingEditMoved",',
    'ok:Flag,workspace:WorkspaceId(manifest["id"].clone()),drafts:Document(doc["composerDrafts"].clone()),',
    'record!(Conflict{revision:Option<String>=>"draftRevision",draft:Option<Document>=>"currentDraft",});',
    'Conflict{revision:revision(current),draft:(!draft.is_null()).then(||Document(draft.clone())),}.write()',
  ]) assert.ok(writer.includes(fragment), fragment)
  for (const fragment of ['Drafts::new(m,&doc)', 'response.moved=Some(reply::Flag);',
    '.with_details(reply::conflict(current,&doc["composerDrafts"][&conversation]))',
    'handle_stored(ctx,m,method,body,read_id,None)?.write()', 'format!("draft:{:x}"', 'format!("clear:{at}"',
    's.encode_utf16().count()', 'constMAX_DRAFT_FILES:usize=64', 'constDRAFT_FILE_ID_UTF16:usize=200', 'constDRAFT_FILE_NAME_UTF16:usize=1000',
    '("fileName",DRAFT_FILE_NAME_UTF16)', '("mimeType",DRAFT_FILE_ID_UTF16)', 'chars(id)<=DRAFT_FILE_ID_UTF16']) {
    assert.ok(rust.includes(fragment), fragment)
  }
  assert.ok(http.includes('path.ends_with("/studio-ui-state")&&method=="PATCH"'))
  assert.ok(http.includes('matches!(code,"studio_composer_drafts_full"|"studio_composer_draft_conflict")'))
})

test("legacy replies and a valid target alongside broken draft rows still confirm", async () => {
  const rows = { broken: { attachments: [null] }, p: draft, trailing: 42 }
  const value = await inspect({ ...receipt, composerDrafts: rows })
  assert.equal(value.result, "confirmed")
  assert.equal(value.revision, "draft:1")
  assert.equal((await inspect({ ok: true, composerDrafts: rows })).result, "confirmed")
  assert.equal((await inspect({ ...receipt, draftRevision: null })).result, "confirmed")
  assert.equal((await inspect({ ...receipt, composerDrafts: { p: next }, draftRevision: "draft:new" })).result, "conflict")
  assert.equal((await inspect({ ...receipt, composerDrafts: { p: { ...next, body: draft.body } } })).result, "superseded")
})

test("no false confirmation for arrays, invalid clear rows or inherited keys", async () => {
  for (const composerDrafts of [[], [draft], "x", false, null, { p: null }, { p: 0 }, { p: { updatedAt: next.updatedAt } }]) {
    assert.deepEqual(await inspect({ ok: true, composerDrafts }, null), failed)
  }
  const clear = { ...receipt, composerDrafts: {}, draftRevision: "clear:1" }
  assert.equal((await inspect(clear, null, 200, "toString")).result, "confirmed")
  assert.equal((await inspect(clear, null)).revision, "clear:1")
  assert.deepEqual(await inspect({ ...clear, draftRevision: "draft:2" }, null), failed)
})

test("wrong HTTP and project, contradictory success and malformed revisions cannot advance the base", async () => {
  for (const change of [{ ok: false }, { code: "error" }, { error: "busy" }, { workspaceId: "other" },
    { currentDraft: draft }, { draftRevision: 7 }, { draftRevision: "draft:" }, { draftRevision: "clear:1" },
    { waitingEditMove: true }, { waitingEditMoved: "true" }]) assert.deepEqual(await inspect({ ...receipt, ...change }), failed)
  for (const status of [202, 409, 503]) assert.deepEqual(await inspect(receipt, draft, status), failed)
})

test("an invalid target attachment neither throws nor disappears into a confirmed empty file list", async () => {
  for (const change of [{ attachments: {} }, { attachments: [null] }, { attachments: null }, { removedAttachments: {} },
    { removedAttachments: { batchId: "b", ids: [42] } }, { attachments: [file, null] }]) {
    assert.deepEqual(await inspect({ ...receipt, composerDrafts: { p: { ...draft, ...change } } }), failed)
    assert.deepEqual(await inspect({ ...conflict, currentDraft: { ...next, ...change } }, draft, 409), failed)
  }
})

test("attachment identifiers are compared only after validating their native metadata and UTF-16 limits", async () => {
  const attachment = { ...file, fileName: "😀".repeat(500) }
  const own = { ...draft, attachments: [attachment] }
  const check = (files: unknown[]) => inspect({ ...receipt, composerDrafts: { p: { ...own, attachments: files } } }, own)
  assert.equal((await check([attachment])).result, "confirmed")
  for (const change of [{ sizeBytes: -1 }, { sizeBytes: 2 ** 53 }, { kind: "bad" }, { largePaste: {} },
    { fileName: attachment.fileName + "x" }, { mimeType: "😀".repeat(100) + "x" }]) {
    assert.deepEqual(await check([{ ...attachment, ...change }]), failed)
  }
  const full = Array.from({ length: 64 }, (_, i) => ({ ...file, id: "item-" + i }))
  const batch = { ...draft, attachments: full }
  assert.equal((await inspect({ ...receipt, composerDrafts: { p: batch } }, batch)).result, "confirmed")
  assert.deepEqual(await inspect({ ...receipt, composerDrafts: { p: { ...batch, attachments: [...full, file] } } }, batch), failed)
})

test("409 preserves a real conflict and a refused move, never a false deletion", async () => {
  const current = await inspect(conflict, draft, 409)
  assert.equal(current.result, "conflict")
  assert.deepEqual(current.conflict?.theirs, next)
  assert.equal(current.conflict?.revision, "draft:2")
  assert.equal((await inspect(conflict, draft, 409, "p", false, true)).conflict, undefined)
  assert.equal((await inspect({ code: conflict.code }, draft, 409)).result, "conflict")
  assert.equal((await inspect({ code: "studio_composer_drafts_full" }, draft, 409)).result, "full")
  assert.equal((await inspect({ ...conflict, draftRevision: "clear:2", currentDraft: null }, draft, 409)).conflict?.theirs, null)
  for (const change of [{ ok: true }, { draftRevision: "clear:2" }, { currentDraft: {} },
    { currentDraft: null }, { draftRevision: false }]) assert.deepEqual(await inspect({ ...conflict, ...change }, draft, 409), failed)
})

test("a queue transfer needs an explicit move and the matching draft or clear revision", async () => {
  const id = "p#queue-edit:" + "a".repeat(64)
  const reply = { ...receipt, composerDrafts: { [id]: draft } }
  assert.deepEqual(await inspect(reply, draft, 200, id, true), failed)
  assert.deepEqual(await inspect({ ...reply, draftRevision: null }, draft, 200, id), failed)
  assert.equal((await inspect({ ...reply, waitingEditMoved: true }, draft, 200, id, true)).result, "confirmed")
  assert.equal((await inspect({ ...reply, composerDrafts: {}, draftRevision: "clear:1" }, null, 200, id)).result, "confirmed")
})
