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

import { selectionLimits as desktopAttachmentLimits, selectionReplies, type SelectionSuccess, type SelectionError } from "../../generated/contracts/desktop-host/selection.ts"
import {
  isCodevalancheDesktopHostAttachmentSelectionRequest,
  isCodevalancheDesktopHostAttachmentSelectionResult,
  type CodevalancheDesktopHostAttachmentSelectionKind,
} from "../host-contract/codevalancheDesktopHostAttachmentSelectionSchemas.ts"

export { desktopAttachmentLimits }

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

type Selected = Extract<SelectionSuccess<"attachment_selection_pick">, { canceled: false }>
type CodevalancheDesktopAttachmentPickerSkipped = Pick<Selected["skipped"][number], "name" | "reason"> & { readonly sizeBytes?: number }

export type CodevalancheDesktopPickedAttachments =
  | { readonly kind: "canceled" }
  | {
      readonly kind: "picked"
      readonly files: readonly File[]
      readonly skipped: readonly CodevalancheDesktopAttachmentPickerSkipped[]
      /** A folder had more files than the composer takes. */
      readonly truncated: Selected["truncated"]
    }
  | { readonly kind: "invalid"; readonly error: typeof PAYLOAD_INVALID }
  | { readonly kind: "refused"; readonly error: SelectionError<"attachment_selection_pick"> }
  | { readonly kind: "unavailable" }

const PAYLOAD_INVALID = "attachment_selection_payload_invalid"

function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

export async function pickCodevalancheDesktopAttachments(input: {
  readonly bridge: CodevalancheDesktopAttachmentPickerBridge | null
  readonly kind: CodevalancheDesktopHostAttachmentSelectionKind
}): Promise<CodevalancheDesktopPickedAttachments> {
  const kind = input.kind
  if (!isCodevalancheDesktopHostAttachmentSelectionRequest({ kind })) return { kind: "invalid", error: PAYLOAD_INVALID }
  if (typeof input.bridge?.pick !== "function") return { kind: "unavailable" }
  let payload: unknown
  try {
    payload = await input.bridge.pick(kind)
  } catch {
    return { kind: "unavailable" }
  }
  if (!isCodevalancheDesktopHostAttachmentSelectionResult(payload, desktopAttachmentLimits)) {
    return { kind: "invalid", error: PAYLOAD_INVALID }
  }
  // Earlier hosts allowed sizeBytes on unreadable rows and omitted it on
  // measured skips. Validate those rows above and project every other field
  // through the current writer, including all current skipped rows.
  if (!selectionReplies.attachment_selection_pick(payload)) {
    if (!payload.ok || payload.canceled) return { kind: "invalid", error: PAYLOAD_INVALID }
    const skipped = payload.skipped.filter(row =>
      row.reason === "unreadable" ? row.sizeBytes === undefined : row.sizeBytes !== undefined)
    if (skipped.length === payload.skipped.length || !selectionReplies.attachment_selection_pick({ ...payload, skipped })) {
      return { kind: "invalid", error: PAYLOAD_INVALID }
    }
  }
  if (!payload.ok) return { kind: "refused", error: payload.error }
  if (payload.canceled) return { kind: "canceled" }
  return {
    kind: "picked",
    // No `type`: the composer infers it from the name exactly as it does for a
    // dropped or pasted file, so the three doors cannot classify differently.
    files: payload.files.map((file) => new File([decodeBase64(file.contentBase64)], file.name)),
    skipped: payload.skipped.map((entry) => ({ name: entry.name, reason: entry.reason, ...(entry.reason === "too_large" && entry.sizeBytes !== undefined && { sizeBytes: entry.sizeBytes }) })),
    truncated: payload.truncated,
  }
}
