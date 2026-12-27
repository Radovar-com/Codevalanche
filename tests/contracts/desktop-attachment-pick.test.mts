import { selectionReplies } from "../../lib/generated/contracts/desktop-host/selection.ts"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import test from "node:test"
import { runInNewContext } from "node:vm"
import { desktopAttachmentContract } from "../../scripts/contracts/desktop-host-attachments.mjs"
import { desktopAttachmentLimits } from "../../lib/generated/contracts/desktop-host/index.ts"
import {
  isCodevalancheDesktopHostAttachmentSelectionResult as accepts,
} from "../../lib/desktop/host-contract/codevalancheDesktopHostAttachmentSelectionSchemas.ts"
import {
  pickCodevalancheDesktopAttachments, readCodevalancheDesktopAttachmentPickerBridge,
} from "../../lib/desktop/chat/codevalancheDesktopAttachmentPickerClient.ts"
import {
  describeCodevalancheStudioComposerAttachmentPickerNotice, openCodevalancheStudioComposerAttachmentPicker,
} from "../../app/studio/_components/codevalancheStudioComposerAttachmentPicker.ts"

const read = (file: string) => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const bridge = "desktop/src-tauri/src/desktop-host-bridge.js"
const rust = "desktop/src-tauri/src/commands/attachment_selection.rs"
const schema = "lib/desktop/host-contract/codevalancheDesktopHostAttachmentSelectionSchemas.ts"
const studio = "app/studio/_components/codevalancheStudioComposerAttachmentPicker.ts"
const item = { name: "test.txt", contentBase64: "YWJj", sizeBytes: 3 }
const picked = { ok: true, canceled: false, files: [item], skipped: [], truncated: false }
const rows = (n: number) => Array.from({ length: n }, () => item)
const generate = (get: typeof read) => desktopAttachmentContract(get, get(bridge)).join("\n")

async function attempt(reply: unknown, kind: "files" | "folder" = "files") {
  const calls: unknown[] = [], notices: unknown[] = [], files: File[] = []
  const window = { __TAURI_INTERNALS__: {
    transformCallback: () => 0,
    invoke: async (name: string, args: unknown) => { calls.push([name, structuredClone(args)]); return reply },
  } }
  runInNewContext(read(bridge), {
    window, __RENDERER_DRAWS_CONTROLS__: true, __STRIP_HEIGHT__: 32, __MOBILE_BRIDGE_AVAILABLE__: false,
  })
  const port = readCodevalancheDesktopAttachmentPickerBridge(window)
  assert.ok(port)
  const outcome = await openCodevalancheStudioComposerAttachmentPicker({
    bridge: port, kind, openHtmlInput() { assert.fail("desktop never opens the web input") },
    onNotice: messages => notices.push(...messages), onFiles: accepted => files.push(...accepted),
  })
  assert.deepEqual(calls, [["attachment_selection_pick", { request: { kind } }]])
  return { outcome, files, notices }
}

test("Studio takes at most the host file count without limiting the list of skipped names", async () => {
  const { files, bytes } = desktopAttachmentLimits
  const allowed = await attempt({ ...picked, files: rows(files), skipped: [
    { name: "large.txt", reason: "too_large", sizeBytes: bytes + 1 },
    ...rows(files + 1).map((_, i) => ({ name: i + ".txt", reason: "too_many", sizeBytes: 1 })),
  ] })
  assert.equal(allowed.outcome, "picked")
  assert.equal(allowed.files.length, files)
  assert.equal(await allowed.files[0]!.text(), "abc")
  assert.deepEqual(allowed.notices, [
    { key: "studio.composer.attachmentPicker.tooLarge", values: { names: "large.txt", megabytes: bytes / (1024 * 1024) } },
    { key: "studio.composer.attachmentPicker.tooMany", values: {
      names: rows(files + 1).map((_, i) => i + ".txt").join(", "), count: files,
    } },
  ])
  assert.deepEqual(await attempt({ ...picked, files: rows(files + 1) }),
    { outcome: "invalid", files: [], notices: [{ key: "studio.composer.attachmentPicker.failed" }] })
})

test("folder truncation and cancellations keep their meaning and all native refusals remain visible", async () => {
  const empty = { name: "empty.txt", contentBase64: "", sizeBytes: 0 }
  const folder = await attempt({ ...picked, files: [empty], truncated: true }, "folder")
  assert.equal(folder.files[0]!.size, 0)
  assert.deepEqual(folder.notices, [{ key: "studio.composer.attachmentPicker.folderTruncated", values: { count: desktopAttachmentLimits.files } }])
  assert.deepEqual(await attempt({ ...picked, canceled: true, files: [] }), { outcome: "canceled", files: [], notices: [] })
  for (const error of ["unauthorized_sender", "attachment_selection_worker_failed", "attachment_selection_request_invalid",
    "attachment_selection_unavailable"]) {
    const reply = { ok: false, error }
    assert.deepEqual(await pickCodevalancheDesktopAttachments({ kind: "files", bridge: { pick: async () => reply } }), { kind: "refused", error })
    assert.deepEqual(await attempt(reply), { outcome: "refused", files: [], notices: [{ key: "studio.composer.attachmentPicker.failed" }] })
  }
})

test("invalid picker kinds never call the bridge, malformed successes never reach onFiles", async () => {
  let calls = 0
  const result = await Reflect.apply(pickCodevalancheDesktopAttachments, null, [{
    kind: "other", bridge: { pick: async () => { calls++; return picked } },
  }])
  assert.equal(calls, 0)
  assert.deepEqual(result, { kind: "invalid", error: "attachment_selection_payload_invalid" })
  for (const change of [{ files: [null] }, { files: Array(1) }, { skipped: Array(1) }, { canceled: true },
    { files: [{ ...item, contentBase64: "A=" }] }, { files: [{ ...item, sizeBytes: 2 }] },
    { skipped: [{ name: "small.txt", reason: "too_large", sizeBytes: desktopAttachmentLimits.bytes }] },
    { skipped: [{ name: "first.txt", reason: "too_many", sizeBytes: 1 }] }]) {
    assert.equal((await attempt({ ...picked, ...change })).outcome, "invalid")
  }
})

test("changing the exported limits reaches the validator and the Studio notices without large buffers", () => {
  const code = desktopAttachmentContract(read, read(bridge), { files: 2, bytes: 3 }).join("\n")
  const limits = JSON.parse(code.split(" = ")[1]!.split(" as const")[0]!)
  assert.deepEqual(limits, { files: 2, bytes: 3 })
  assert.equal(accepts({ ...picked, files: rows(2) }, limits), true)
  assert.equal(accepts({ ...picked, files: rows(3) }, limits), false)
  assert.equal(accepts({ ...picked, files: [{ ...item, contentBase64: "YWJjZA==", sizeBytes: 4 }] }, limits), false)
  const source = read(studio)
  const from = source.indexOf("const CODEVALANCHE_STUDIO_COMPOSER_PICKER_MAX_FILES")
  const to = source.indexOf("export async function openCodevalancheStudioComposerAttachmentPicker")
  assert.ok(from > 0 && to > from)
  const script = stripTypeScriptTypes(source.slice(from, to).replaceAll("export function", "function"))
  const describe: typeof describeCodevalancheStudioComposerAttachmentPickerNotice =
    Function("desktopAttachmentLimits", script + "\nreturn describeCodevalancheStudioComposerAttachmentPickerNotice")(limits)
  const notices = describe({ kind: "picked", files: [], truncated: true, skipped: [{ name: "x", reason: "too_large" }] })
  assert.deepEqual(notices, [
    { key: "studio.composer.attachmentPicker.tooLarge", values: { names: "x", megabytes: 3 / (1024 * 1024) } },
    { key: "studio.composer.attachmentPicker.folderTruncated", values: { count: 2 } },
  ])
})

test("Rust, JS binding and TypeScript attachment declarations remain in sync", t => {
  assert.ok(read("lib/generated/contracts/desktop-host/index.ts").includes("\n" + generate(read) + "\n"))
  const cases: [string, string, string][] = [
    [rust, '("attachment_selection_pick", "attachmentSelection.pick")', '("attachment_selection_pick", "other")'],
    [rust, 'exact_object(request, &["kind"]', 'exact_object(request, &["other"]'],
    [rust, 'Some("folder") =>', 'Some("directory") =>'],
    [rust, 'files.len() >= MAX_FILES', 'files.len() > MAX_FILES'],
    [rust, 'metadata.len() > MAX_FILE_BYTES', 'metadata.len() >= MAX_FILE_BYTES'],
    [bridge, "call('attachment_selection_pick', { kind })", "call('attachment_selection_pick', { other: kind })"],
    [bridge, "request: request === undefined ? null : request", "request: null"],
    [schema, 'request.kind === "folder"', 'request.kind === "other"'],
    [schema, 'readonly sizeBytes: number', 'readonly sizeBytes: string'],
    [schema, '["too_large", "too_many", "unreadable"]', '["other", "too_many", "unreadable"]'],
    [schema, '"too_large" | "too_many"', '"other" | "too_many"'],
    [schema, '| "attachment_selection_unavailable"', '| "other"'],
  ]
  for (const [file, before, after] of cases) {
    assert.ok(read(file).includes(before), before)
    assert.throws(() => generate(f => f === file ? read(f).replace(before, after) : read(f)), /Desktop attachment:/u, before)
  }
  const replies = [
    { ...picked, files: [{ name: item.name, sizeBytes: item.sizeBytes, other: item.contentBase64 }] },
    { ...picked, canceled: true },
    { ...picked, skipped: [{ name: "x", reason: "other", sizeBytes: 1 }] },
    { ok: false, error: "other" },
  ]
  for (const reply of replies) assert.equal(selectionReplies.attachment_selection_pick(reply), false)
  t.diagnostic("Attachment drift: " + cases.length + " bindings and " + replies.length + " malformed replies")
})
