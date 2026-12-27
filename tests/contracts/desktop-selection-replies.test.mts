import assert from "node:assert/strict"
import test from "node:test"
import { selectionReplies as accepts } from "../../lib/generated/contracts/desktop-host/selection.ts"
import { pickCodevalancheDesktopGithubImportFolderFromGlobal } from "../../lib/desktop/codevalancheDesktopModeClient.ts"
import { pickCodevalancheDesktopAttachments } from "../../lib/desktop/chat/codevalancheDesktopAttachmentPickerClient.ts"

const pick = (raw: unknown) => pickCodevalancheDesktopGithubImportFolderFromGlobal({
  codevalancheDesktop: { pickGithubImportFolder: async () => raw },
})

test("only the import selector carries the opaque proof, and a cancellation carries no path", async () => {
  const ordinary = { ok: true, canceled: false, path: "/fixture" }
  const signed = { ...ordinary, pickerProof: "p." + "s".repeat(43) }
  assert.deepEqual(await pick(signed), signed)
  assert.equal(accepts.pick_workspace_folder(signed), false)
  assert.equal(accepts.create_workspace_folder(signed), false)
  for (const raw of [ordinary, { ...signed, pickerProof: "p.x" }, { ...signed, path: "/../fixture" },
    { ...signed, canceled: true }, { ...signed, ok: false }, { ...signed, extra: true }]) {
    const answer = await pick(raw)
    assert.equal(answer.ok, false)
    assert.equal(answer.path, null)
    assert.equal(answer.pickerProof, undefined)
  }
  const canceled = { ok: true, canceled: true, path: null }
  assert.deepEqual(await pick(canceled), canceled)
  assert.deepEqual(await pick({ ok: true, canceled: true }), canceled)
  const unsigned = { ok: false, canceled: false, path: null, error: "github_import_picker_proof_unavailable" }
  assert.deepEqual(await pick(unsigned), { ...unsigned, status: "refused" })
  assert.equal(accepts.pick_workspace_folder(unsigned), false)
  assert.deepEqual(await pick({ ok: false, error: "unauthorized_sender" }), { ...unsigned, status: "refused", error: "unauthorized_sender" })
  let reads = 0
  assert.equal((await pick({ ...signed, get pickerProof() { reads++; return signed.pickerProof } })).ok, false)
  assert.equal(reads, 0)
})

test("editor discovery distinguishes an empty array from malformed entries", () => {
  assert.ok(accepts.list_workspace_editors({ ok: true, editors: [] }))
  assert.ok(accepts.list_workspace_editors({ ok: true, editors: ["cursor", "windsurf", "vscode"] }))
  let reads = 0
  const accessor = Object.defineProperty([], 0, { enumerable: true, get() { reads++; return "cursor" } })
  for (const editors of [accessor, Array(1), ["other"], "cursor", null]) {
    assert.equal(accepts.list_workspace_editors({ ok: true, editors }), false)
  }
  assert.equal(reads, 0)
})

test("legacy skipped sizes stay readable without loosening current writer checks", async () => {
  const skipped = [{ name: "large", reason: "too_large" }, { name: "gone", reason: "unreadable", sizeBytes: 2 }]
  const raw = { ok: true, canceled: false, files: [], skipped, truncated: true }
  assert.equal(accepts.attachment_selection_pick(raw), false)
  const read = (reply: unknown) => pickCodevalancheDesktopAttachments({ kind: "folder", bridge: { pick: async () => reply } })
  assert.deepEqual(await read(raw), {
    kind: "picked", files: [], skipped: skipped.map(({ name, reason }) => ({ name, reason })), truncated: true,
  })
  for (const bad of [{ ...raw, canceled: true }, { ...raw, files: [null] },
    { ...raw, skipped: [...skipped, { name: "x", reason: "other" }] }]) {
    assert.equal((await read(bad)).kind, "invalid")
  }
})
