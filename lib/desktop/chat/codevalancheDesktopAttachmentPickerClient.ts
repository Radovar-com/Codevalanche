/**
 * The page's door to the shell's attachment picker (Q64, QA night 25 Sep 2026):
 * `window.codevalancheDesktop.attachmentSelection.pick`.
 *
 * WHY IT EXISTS. The composer used to open WebView2's own file chooser through
 * a hidden `<input type="file">`. On the installed 0.2.7811 that chooser came
 * up as a tiny unowned "Open" window in the bottom-left corner of the screen,
 * behind another application, and modal: the whole app stayed blocked until it
 * was found. The shell's dialog is owned by the Studio window, so it opens
 * centred on it and in front of it.
 *
 * WHERE THE HTML INPUT STAYS. A page with no shell (the web preview, a browser
 * tab) has no bridge; `readCodevalancheDesktopAttachmentPickerBridge` answers
 * null there and the caller keeps the `<input>`. A shell that has the bridge is
 * never sent to the `<input>`, including when its dialog fails: the failure is
 * reported instead, because falling back would reopen the exact dialog this
 * module exists to replace.
 *
 * Pure apart from `File` and `atob`, both of which Node provides, so it runs
 * under `node --test`.
 */

import {
  isCodevalancheDesktopHostAttachmentSelectionResult,
  type CodevalancheDesktopHostAttachmentSelectionKind,
  type CodevalancheDesktopHostAttachmentSelectionSkipReason,
} from "../host-contract/codevalancheDesktopHostAttachmentSelectionSchemas.ts"

export type CodevalancheDesktopAttachmentPickerBridge = {
  pick(kind: CodevalancheDesktopHostAttachmentSelectionKind): Promise<unknown>
}

type GlobalLike = {
  readonly codevalancheDesktop?: { readonly attachmentSelection?: unknown }
}

export function readCodevalancheDesktopAttachmentPickerBridge(
  globalLike: unknown = globalThis,
): CodevalancheDesktopAttachmentPickerBridge | null {
  const candidate = (globalLike as GlobalLike | null)?.codevalancheDesktop?.attachmentSelection
  if (!candidate || typeof candidate !== "object") return null
  const bridge = candidate as Partial<CodevalancheDesktopAttachmentPickerBridge>
  return typeof bridge.pick === "function" ? (bridge as CodevalancheDesktopAttachmentPickerBridge) : null
}

type CodevalancheDesktopAttachmentPickerSkipped = {
  readonly name: string
  readonly reason: CodevalancheDesktopHostAttachmentSelectionSkipReason
}

export type CodevalancheDesktopAttachmentPickOutcome =
  | { readonly kind: "canceled" }
  | {
      readonly kind: "picked"
      readonly files: readonly File[]
      readonly skipped: readonly CodevalancheDesktopAttachmentPickerSkipped[]
      /** A folder had more files than the composer takes. */
      readonly truncated: boolean
    }
  | { readonly kind: "failed"; readonly error: string }

const PAYLOAD_INVALID = "attachment_selection_payload_invalid"

function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

export async function pickCodevalancheDesktopAttachments(input: {
  readonly bridge: CodevalancheDesktopAttachmentPickerBridge
  readonly kind: CodevalancheDesktopHostAttachmentSelectionKind
}): Promise<CodevalancheDesktopAttachmentPickOutcome> {
  let payload: unknown
  try {
    payload = await input.bridge.pick(input.kind)
  } catch (error) {
    return { kind: "failed", error: error instanceof Error && error.message ? error.message : PAYLOAD_INVALID }
  }
  if (!isCodevalancheDesktopHostAttachmentSelectionResult(payload)) {
    return { kind: "failed", error: PAYLOAD_INVALID }
  }
  if (!payload.ok) return { kind: "failed", error: payload.error }
  if (payload.canceled) return { kind: "canceled" }
  return {
    kind: "picked",
    // No `type`: the composer infers it from the name exactly as it does for a
    // dropped or pasted file, so the three doors cannot classify differently.
    files: payload.files.map((file) => new File([decodeBase64(file.contentBase64)], file.name)),
    skipped: payload.skipped.map((entry) => ({ name: entry.name, reason: entry.reason })),
    truncated: payload.truncated,
  }
}
