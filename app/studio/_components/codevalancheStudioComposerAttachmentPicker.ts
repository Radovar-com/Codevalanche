/**
 * How the composer opens its file picker (Q64/Q63, QA night 25 Sep 2026).
 *
 * Q64: "+ ▸ Add photos & files" clicked a hidden `<input type="file">`, and in
 * the desktop app that opened WebView2's own chooser — a tiny unowned "Open"
 * window at the bottom-left of the screen, behind another app, modal, blocking
 * the whole window until it was found. In the desktop app the composer now asks
 * the shell (`attachmentSelection.pick`), whose dialog is owned by the Studio
 * window. The `<input>` stays for the web preview, which has no shell.
 *
 * Q63: the menu printed "Ctrl+U" beside the entry and nothing listened for it.
 * The composer's own key handler now takes Ctrl+U (⌘U on macOS) to the same
 * picker, through `isCodevalancheStudioComposerAttachShortcut`.
 *
 * RETIRED HERE: `fileInputRef.current?.click()` / `folderInputRef.current?.click()`
 * as the desktop app's route to a file dialog.
 */

import type { CodevalancheStudioMessage } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import {
  desktopAttachmentLimits,
  pickCodevalancheDesktopAttachments,
  type CodevalancheDesktopAttachmentPickerBridge,
  type CodevalancheDesktopPickedAttachments,
} from "../../../lib/desktop/chat/codevalancheDesktopAttachmentPickerClient.ts"

export type CodevalancheStudioComposerAttachmentPickerKind = Parameters<CodevalancheDesktopAttachmentPickerBridge["pick"]>[0]

/** The composer attachment limit the shell enforces (`attachment_selection.rs` MAX_FILES). */
const CODEVALANCHE_STUDIO_COMPOSER_PICKER_MAX_FILES = desktopAttachmentLimits.files
/** The largest file the shell hands back (`attachment_selection.rs` MAX_FILE_BYTES). */
const CODEVALANCHE_STUDIO_COMPOSER_PICKER_MAX_MEGABYTES = desktopAttachmentLimits.bytes / (1024 * 1024)

/**
 * Ctrl+U (⌘U on macOS), and nothing else: Shift or Alt with it is some other
 * chord, and a key held down must not reopen the dialog on every repeat.
 */
export function isCodevalancheStudioComposerAttachShortcut(event: {
  readonly key: string
  readonly ctrlKey: boolean
  readonly metaKey: boolean
  readonly shiftKey: boolean
  readonly altKey: boolean
  readonly repeat?: boolean
  readonly isComposing?: boolean
}): boolean {
  if (event.isComposing === true || event.repeat === true) return false
  if (event.shiftKey || event.altKey) return false
  if (!(event.ctrlKey || event.metaKey)) return false
  return event.key === "u" || event.key === "U"
}

/**
 * What to tell the person after a pick, as one localized message, or null when
 * there is nothing to say. Every file that did not come back is named: a file
 * that silently fails to appear is the one outcome worse than a refusal.
 */
export function describeCodevalancheStudioComposerAttachmentPickerNotice(
  outcome: CodevalancheDesktopPickedAttachments,
): CodevalancheStudioMessage[] {
  if (outcome.kind === "canceled") return []
  // One sentence for every failure: the host's code names a cause the person
  // cannot act on differently, and a raw code is never shown.
  if (outcome.kind !== "picked") return [{ key: "studio.composer.attachmentPicker.failed" }]
  const namesFor = (reason: string) => outcome.skipped
    .filter((entry) => entry.reason === reason)
    .map((entry) => entry.name)
    .join(", ")
  const messages: CodevalancheStudioMessage[] = []
  const tooLarge = namesFor("too_large")
  if (tooLarge) {
    messages.push({
      key: "studio.composer.attachmentPicker.tooLarge",
      values: { names: tooLarge, megabytes: CODEVALANCHE_STUDIO_COMPOSER_PICKER_MAX_MEGABYTES },
    })
  }
  const tooMany = namesFor("too_many")
  if (tooMany) {
    messages.push({
      key: "studio.composer.attachmentPicker.tooMany",
      values: { names: tooMany, count: CODEVALANCHE_STUDIO_COMPOSER_PICKER_MAX_FILES },
    })
  }
  const unreadable = namesFor("unreadable")
  if (unreadable) messages.push({ key: "studio.composer.attachmentPicker.unreadable", values: { names: unreadable } })
  if (outcome.truncated) {
    messages.push({
      key: "studio.composer.attachmentPicker.folderTruncated",
      values: { count: CODEVALANCHE_STUDIO_COMPOSER_PICKER_MAX_FILES },
    })
  }
  return messages
}

/**
 * Opens the right picker and delivers what it returned.
 *
 * With a shell bridge, the shell's dialog is the ONLY route, including when it
 * fails — a failure is reported, never answered by opening the WebView2 chooser
 * this replaces. Without one (the web preview), the `<input>` opens as before.
 */
export async function openCodevalancheStudioComposerAttachmentPicker(input: {
  readonly kind: CodevalancheStudioComposerAttachmentPickerKind
  readonly bridge: CodevalancheDesktopAttachmentPickerBridge | null
  readonly openHtmlInput: () => void
  readonly onFiles: (files: File[]) => void
  /** Offers a file too large for a message to another place. True when it did, and then no refusal is shown for it. */
  readonly offerElsewhere?: (file: { readonly name: string; readonly size: number }) => boolean
  readonly onNotice: (messages: CodevalancheStudioMessage[]) => void
}): Promise<"html-input" | CodevalancheDesktopPickedAttachments["kind"]> {
  if (!input.bridge) {
    input.openHtmlInput()
    return "html-input"
  }
  const outcome = await pickCodevalancheDesktopAttachments({ bridge: input.bridge, kind: input.kind })
  if (outcome.kind === "picked" && outcome.files.length > 0) input.onFiles([...outcome.files])
  const notice = describeCodevalancheStudioComposerAttachmentPickerNotice(outcome.kind !== "picked" ? outcome : {
    ...outcome,
    skipped: outcome.skipped.filter(({ name, reason, sizeBytes }) =>
      !(reason === "too_large" && sizeBytes !== undefined && input.offerElsewhere?.({ name, size: sizeBytes }))),
  })
  if (notice.length > 0) input.onNotice(notice)
  return outcome.kind
}
