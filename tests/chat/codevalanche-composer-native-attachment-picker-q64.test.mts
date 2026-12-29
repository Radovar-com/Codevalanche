/**
 * Q64 / Q63 (QA night, 25 Sep 2026) — the composer's file picker.
 *
 * Measured on the installed 0.2.7811: "+ ▸ Add photos & files" opened
 * WebView2's own chooser (the hidden `<input type="file">`) as a tiny "Open"
 * window at the bottom-left of the screen, owned by msedgewebview2.exe, behind
 * an unrelated app — and modal, so the whole window stayed blocked. Ctrl+U,
 * printed beside the entry, did nothing.
 *
 * Pinned here:
 *  1. In the desktop app the composer asks the shell
 *     (`attachmentSelection.pick`), whose dialog is owned by the Studio window;
 *     the `<input>` opens only where there is no shell (the web preview), and
 *     a shell whose dialog fails is NEVER sent back to the `<input>`.
 *  2. What the shell hands back becomes real `File`s with the chosen bytes, and
 *     every file it could not add is named to the person.
 *  3. Ctrl+U (⌘U) opens the same picker, from the composer.
 *  4. The contract, the bridge and the Rust command agree.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { readCodevalancheStudioChatPanelSource } from "../helpers/readCodevalancheStudioChatPanelSource.mts"

import {
  isCodevalancheDesktopHostAttachmentSelectionRequest,
  isCodevalancheDesktopHostAttachmentSelectionResult,
} from "../../lib/desktop/host-contract/codevalancheDesktopHostAttachmentSelectionSchemas.ts"
import {
  pickCodevalancheDesktopAttachments,
  readCodevalancheDesktopAttachmentPickerBridge,
} from "../../lib/desktop/chat/codevalancheDesktopAttachmentPickerClient.ts"
import {
  describeCodevalancheStudioComposerAttachmentPickerNotice,
  isCodevalancheStudioComposerAttachShortcut,
  openCodevalancheStudioComposerAttachmentPicker,
} from "../../app/studio/_components/codevalancheStudioComposerAttachmentPicker.ts"
import { CODEVALANCHE_DESKTOP_HOST_CAPABILITIES } from "../../lib/desktop/codevalancheDesktopHostContract.ts"
import { CODEVALANCHE_KEYBOARD_SHORTCUTS } from "../../lib/ui/keyboard-shortcuts.ts"

const ROOT = path.resolve(import.meta.dirname, "../..")
const read = (relative: string) => readFileSync(path.join(ROOT, relative), "utf8")

const HELLO = Buffer.from("# hello").toString("base64")

test("the contract accepts only a files/folder request and a well-formed answer", () => {
  assert.equal(isCodevalancheDesktopHostAttachmentSelectionRequest({ kind: "files" }), true)
  assert.equal(isCodevalancheDesktopHostAttachmentSelectionRequest({ kind: "folder" }), true)
  for (const request of [undefined, null, {}, { kind: "path" }, { kind: "files", path: "C:\\Windows" }, "files"]) {
    assert.equal(isCodevalancheDesktopHostAttachmentSelectionRequest(request), false, JSON.stringify(request))
  }

  const picked = {
    ok: true,
    canceled: false,
    files: [{ name: "notes.md", sizeBytes: 7, contentBase64: HELLO }],
    skipped: [{ name: "huge.mov", reason: "too_large", sizeBytes: 50_000_000 }],
    truncated: false,
  }
  assert.equal(isCodevalancheDesktopHostAttachmentSelectionResult(picked), true)
  assert.equal(isCodevalancheDesktopHostAttachmentSelectionResult({ ok: true, canceled: true, files: [], skipped: [], truncated: false }), true)
  assert.equal(isCodevalancheDesktopHostAttachmentSelectionResult({ ok: false, error: "attachment_selection_unavailable" }), true)
  // The byte count must match the bytes: a lying size is refused.
  assert.equal(isCodevalancheDesktopHostAttachmentSelectionResult({
    ...picked, files: [{ name: "notes.md", sizeBytes: 8, contentBase64: HELLO }],
  }), false)
  // A cancellation carries nothing.
  assert.equal(isCodevalancheDesktopHostAttachmentSelectionResult({ ...picked, canceled: true }), false)
  // Only the three reasons the host names.
  assert.equal(isCodevalancheDesktopHostAttachmentSelectionResult({
    ...picked, skipped: [{ name: "x", reason: "virus" }],
  }), false)
  assert.equal(isCodevalancheDesktopHostAttachmentSelectionResult({ ok: false, error: "something_else" }), false)
})

test("the bridge is found only on a shell that provides it", () => {
  assert.equal(readCodevalancheDesktopAttachmentPickerBridge({}), null)
  assert.equal(readCodevalancheDesktopAttachmentPickerBridge({ codevalancheDesktop: {} }), null)
  assert.equal(readCodevalancheDesktopAttachmentPickerBridge({ codevalancheDesktop: { attachmentSelection: { pick: 1 } } }), null)
  const pick = async () => null
  assert.equal(readCodevalancheDesktopAttachmentPickerBridge({ codevalancheDesktop: { attachmentSelection: { pick } } })?.pick, pick)
})

test("what the shell picked becomes real files with the chosen bytes", async () => {
  const kinds: string[] = []
  const outcome = await pickCodevalancheDesktopAttachments({
    kind: "files",
    bridge: {
      async pick(kind) {
        kinds.push(kind)
        return {
          ok: true,
          canceled: false,
          files: [{ name: "notes.md", sizeBytes: 7, contentBase64: HELLO }],
          skipped: [{ name: "gone.txt", reason: "unreadable" }],
          truncated: false,
        }
      },
    },
  })
  assert.deepEqual(kinds, ["files"])
  assert.equal(outcome.kind, "picked")
  if (outcome.kind !== "picked") return
  assert.equal(outcome.files.length, 1)
  assert.equal(outcome.files[0].name, "notes.md")
  assert.equal(await outcome.files[0].text(), "# hello")
  assert.deepEqual(outcome.skipped, [{ name: "gone.txt", reason: "unreadable" }])

  assert.deepEqual(await pickCodevalancheDesktopAttachments({
    kind: "files",
    bridge: { pick: async () => ({ ok: true, canceled: true, files: [], skipped: [], truncated: false }) },
  }), { kind: "canceled" })
  assert.deepEqual(await pickCodevalancheDesktopAttachments({
    kind: "files",
    bridge: { pick: async () => ({ ok: false, error: "attachment_selection_unavailable" }) },
  }), { kind: "refused", error: "attachment_selection_unavailable" })
  assert.deepEqual(await pickCodevalancheDesktopAttachments({
    kind: "files",
    bridge: { pick: async () => ({ garbage: true }) },
  }), { kind: "invalid", error: "attachment_selection_payload_invalid" })
})

test("the desktop app never falls back to the WebView2 chooser; the web preview keeps the input", async () => {
  let htmlInputOpened = 0
  const delivered: File[][] = []
  const notices: unknown[] = []
  const common = {
    openHtmlInput: () => { htmlInputOpened += 1 },
    onFiles: (files: File[]) => delivered.push(files),
    onNotice: (messages: unknown) => notices.push(messages),
  }

  // Web preview: no bridge, the input opens exactly as before.
  assert.equal(await openCodevalancheStudioComposerAttachmentPicker({ ...common, kind: "files", bridge: null }), "html-input")
  assert.equal(htmlInputOpened, 1)

  // Desktop: the shell's dialog failed. Reported, and the input stays shut.
  assert.equal(await openCodevalancheStudioComposerAttachmentPicker({
    ...common,
    kind: "files",
    bridge: { pick: async () => ({ ok: false, error: "attachment_selection_worker_failed" }) },
  }), "refused")
  assert.equal(htmlInputOpened, 1, "a failed shell dialog must not reopen the WebView2 chooser")
  assert.deepEqual(notices.at(-1), [{ key: "studio.composer.attachmentPicker.failed" }])

  // Desktop: picked files are delivered; a cancel says nothing.
  assert.equal(await openCodevalancheStudioComposerAttachmentPicker({
    ...common,
    kind: "folder",
    bridge: { pick: async () => ({ ok: true, canceled: false, files: [{ name: "a.txt", sizeBytes: 7, contentBase64: HELLO }], skipped: [], truncated: true }) },
  }), "picked")
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0][0].name, "a.txt")
  const noticeCount = notices.length
  await openCodevalancheStudioComposerAttachmentPicker({
    ...common,
    kind: "files",
    bridge: { pick: async () => ({ ok: true, canceled: true, files: [], skipped: [], truncated: false }) },
  })
  assert.equal(notices.length, noticeCount, "a cancel is not news")
})

test("a large file another place takes is not refused; the others are", async () => {
  const notices: unknown[] = [], offered: unknown[] = []
  const skipped = [{ name: "trip.mov", reason: "too_large", sizeBytes: 40_000_000 }, { name: "book.pdf", reason: "too_large", sizeBytes: 50_000_000 }]
  await openCodevalancheStudioComposerAttachmentPicker({
    kind: "files", openHtmlInput: () => {}, onFiles: () => {},
    bridge: { pick: async () => ({ ok: true, canceled: false, files: [], skipped, truncated: false }) },
    offerElsewhere: file => { offered.push(file); return file.name === "trip.mov" },
    onNotice: messages => notices.push(messages),
  })
  assert.deepEqual(offered, [{ name: "trip.mov", size: 40_000_000 }, { name: "book.pdf", size: 50_000_000 }])
  assert.deepEqual(notices, [[{ key: "studio.composer.attachmentPicker.tooLarge", values: { names: "book.pdf", megabytes: 32 } }]])
})

test("every file the picker could not add is named, by reason", () => {
  const messages = describeCodevalancheStudioComposerAttachmentPickerNotice({
    kind: "picked",
    files: [],
    skipped: [
      { name: "movie.mov", reason: "too_large" },
      { name: "f13.txt", reason: "too_many" },
      { name: "f14.txt", reason: "too_many" },
      { name: "locked.pdf", reason: "unreadable" },
    ],
    truncated: true,
  })
  assert.deepEqual(messages, [
    { key: "studio.composer.attachmentPicker.tooLarge", values: { names: "movie.mov", megabytes: 32 } },
    { key: "studio.composer.attachmentPicker.tooMany", values: { names: "f13.txt, f14.txt", count: 12 } },
    { key: "studio.composer.attachmentPicker.unreadable", values: { names: "locked.pdf" } },
    { key: "studio.composer.attachmentPicker.folderTruncated", values: { count: 12 } },
  ])
  assert.deepEqual(describeCodevalancheStudioComposerAttachmentPickerNotice({ kind: "canceled" }), [])
})

test("Ctrl+U (⌘U) and nothing else opens the picker", () => {
  const base = { key: "u", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false }
  assert.equal(isCodevalancheStudioComposerAttachShortcut(base), true)
  assert.equal(isCodevalancheStudioComposerAttachShortcut({ ...base, key: "U" }), true)
  assert.equal(isCodevalancheStudioComposerAttachShortcut({ ...base, ctrlKey: false, metaKey: true }), true)
  assert.equal(isCodevalancheStudioComposerAttachShortcut({ ...base, ctrlKey: false }), false)
  assert.equal(isCodevalancheStudioComposerAttachShortcut({ ...base, shiftKey: true }), false)
  assert.equal(isCodevalancheStudioComposerAttachShortcut({ ...base, altKey: true }), false)
  assert.equal(isCodevalancheStudioComposerAttachShortcut({ ...base, repeat: true }), false)
  assert.equal(isCodevalancheStudioComposerAttachShortcut({ ...base, isComposing: true }), false)
  assert.equal(isCodevalancheStudioComposerAttachShortcut({ ...base, key: "i" }), false)

  const row = CODEVALANCHE_KEYBOARD_SHORTCUTS.find((entry) => entry.id === "composer-attach-files")
  assert.ok(row, "the chord the menu prints is on the shortcuts screen")
  assert.deepEqual(row.chords, [{ modifiers: ["mod"], key: "U" }])
})

test("the menu entries and the composer's key handler route through the picker, not the hidden input", () => {
  const menu = read("app/studio/_components/CodevalancheStudioChatComposerAttachments.tsx")
  assert.match(menu, /input\.onOpenAttachmentPicker\("files"\)/)
  // d85700b9f (1 Oct): the menu's folder entry opens a project folder (onAddFolder), not a folder attachment.
  // 7 Oct 2026: the entry is now reachable during a run with its reason shown
  // (the + menu opens for files), so it routes through the same off-props
  // helper as its siblings -- still to onAddFolder, never to a hidden input.
  assert.match(menu, /composerAddMenuOffProps\(input\.folderDisabledReason \?\? null, input\.onAddFolder\)/)
  assert.doesNotMatch(menu, /fileInputRef\.current\?\.click\(\)/)
  assert.doesNotMatch(menu, /folderInputRef\.current\?\.click\(\)/)

  const panel = readCodevalancheStudioChatPanelSource()
  assert.match(panel, /onKeyDown=\{handleComposerKeyDown\}/)
  assert.match(panel, /onOpenAttachmentPicker=\{openComposerAttachmentPicker\}/)
  assert.match(panel, /bridge: readCodevalancheDesktopAttachmentPickerBridge\(\)/)
})

test("contract, bridge and Rust command agree, and the dialog's filter is the input's accept list", () => {
  const capability = CODEVALANCHE_DESKTOP_HOST_CAPABILITIES.find((entry) => entry.path === "attachmentSelection.pick")
  assert.ok(capability)
  assert.equal(capability.kind, "command")
  assert.equal(capability.mutability, "interactive_selection")
  assert.equal(capability.requestSchema, "CodevalancheDesktopHostAttachmentSelectionRequest")

  const bridge = read("desktop/src-tauri/src/desktop-host-bridge.js")
  assert.match(bridge, /pick: \(kind\) => call\('attachment_selection_pick', \{ kind \}\)/)

  const rust = read("desktop/src-tauri/src/commands/attachment_selection.rs")
  assert.match(rust, /\.set_parent\(window\)/, "the dialog must be owned by the calling Studio window")
  // Lot D — D1 (Q69): on Windows the same dialog runs on a thread the shell owns, still owned by the
  // calling Studio window, so it can be centred on that window before it is shown.
  assert.match(rust, /show_owned_dialog\(owner\.0 as isize/, "on Windows the dialog goes through the centring runner")
  assert.match(rust, /rfd::FileDialog::new\(\)\.set_parent\(owner\)/, "on Windows the dialog is owned by the Studio window")
  const extensions = [...rust.match(/SUPPORTED_EXTENSIONS: &\[&str\] = &\[([\s\S]*?)\];/)![1].matchAll(/"([a-z0-9]+)"/g)]
    .map((match) => match[1])
  const menu = read("app/studio/_components/CodevalancheStudioChatComposerAttachments.tsx")
  const accept = menu.match(/accept="([^"]+)"/)![1]
  const acceptExtensions = [...new Set(accept.split(",").flatMap((entry) => {
    if (entry.startsWith(".")) return [entry.slice(1)]
    const mime: Record<string, string[]> = {
      "image/png": ["png"], "image/jpeg": ["jpg", "jpeg"], "image/webp": ["webp"], "image/svg+xml": ["svg"],
      "application/pdf": ["pdf"], "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ["docx"],
      "text/plain": ["txt"], "text/markdown": ["md"], "application/json": ["json"],
    }
    return mime[entry] ?? []
  }))]
  assert.deepEqual([...new Set(extensions)].sort(), acceptExtensions.sort())
})
