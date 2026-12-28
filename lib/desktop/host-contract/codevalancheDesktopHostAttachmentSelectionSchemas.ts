/**
 * The raw attachment-picker contract, characterized from
 * `attachment_selection.rs` under `desktop/src-tauri/src/commands` (Q64, QA
 * night 25 Sep 2026).
 *
 * The page names only which picker it wants; the host opens a native dialog
 * OWNED by the Studio window and answers with what the user chose: names,
 * sizes and bytes, plus a named reason for every chosen file that did not come
 * back. No path ever crosses in either direction.
 */

import { readExactSerializableRecordOrNull } from "../../core/readExactSerializableRecord.ts"
import { readExactSerializableArray } from "../../core/readExactSerializableArray.ts"
import type { AttachmentPickRequest } from "../../generated/contracts/desktop-host/index.ts"
import type { SelectionError, SelectionReply, SelectionSuccess } from "../../generated/contracts/desktop-host/selection.ts"

export type CodevalancheDesktopHostAttachmentSelectionRequest = AttachmentPickRequest
export type CodevalancheDesktopHostAttachmentSelectionKind = AttachmentPickRequest["kind"]
type Picked = Extract<SelectionSuccess<"attachment_selection_pick">, { canceled: false }>
type SkippedPick = Picked["skipped"][number]
/** Earlier hosts put a size on unreadable rows and could leave it off the measured ones. */
type EarlierSkipped = Pick<SkippedPick, "name" | "reason"> & Partial<Pick<Extract<SkippedPick, { sizeBytes: unknown }>, "sizeBytes">>
export type CodevalancheDesktopHostAttachmentSelectionResult =
  | Omit<Picked, "canceled" | "skipped"> & {
      readonly canceled: SelectionSuccess<"attachment_selection_pick">["canceled"]
      readonly skipped: readonly EarlierSkipped[]
    }
  | Extract<SelectionReply<"attachment_selection_pick">, { ok: false }>

export const CODEVALANCHE_DESKTOP_HOST_ATTACHMENT_SELECTION_SCHEMA_IDS = Object.freeze({
  "attachmentSelection.pick": Object.freeze([
    "CodevalancheDesktopHostAttachmentSelectionRequest",
    "CodevalancheDesktopHostAttachmentSelectionResult",
  ]),
})

const ERRORS: Readonly<Record<SelectionError<"attachment_selection_pick">, true>> = {
  unauthorized_sender: true,
  attachment_selection_request_invalid: true,
  attachment_selection_worker_failed: true,
  attachment_selection_unavailable: true,
}

const SKIP_REASONS: Readonly<Record<SkippedPick["reason"], true>> = {
  too_large: true, too_many: true, unreadable: true,
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/u

function isSize(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function decodedLength(base64: string): number {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0
  return base64.length / 4 * 3 - padding
}

export function isCodevalancheDesktopHostAttachmentSelectionRequest(
  value: unknown,
): value is CodevalancheDesktopHostAttachmentSelectionRequest {
  const request = readExactSerializableRecordOrNull(value, ["kind"])
  return request !== null && (request.kind === "files" || request.kind === "folder")
}

export function isCodevalancheDesktopHostAttachmentSelectionResult(
  value: unknown,
  limits?: { readonly files: number; readonly bytes: number },
): value is CodevalancheDesktopHostAttachmentSelectionResult {
  const failure = readExactSerializableRecordOrNull(value, ["ok", "error"])
  if (failure) return failure.ok === false && typeof failure.error === "string" && Object.hasOwn(ERRORS, failure.error)
  const result = readExactSerializableRecordOrNull(value, ["ok", "canceled", "files", "skipped", "truncated"])
  if (!result || result.ok !== true || typeof result.canceled !== "boolean" || typeof result.truncated !== "boolean") return false
  const files = readExactSerializableArray(result.files, limits?.files ?? Infinity)
  // An individual multi-select can report more skipped files than were accepted.
  const skippedRows = readExactSerializableArray(result.skipped, Infinity)
  if (!files || !skippedRows) return false
  const filesValid = files.every((entry) => {
    const file = readExactSerializableRecordOrNull(entry, ["name", "sizeBytes", "contentBase64"])
    return file !== null
      && typeof file.name === "string" && file.name.length > 0
      && isSize(file.sizeBytes) && (!limits || file.sizeBytes <= limits.bytes)
      && typeof file.contentBase64 === "string" && file.contentBase64.length % 4 === 0
      && decodedLength(file.contentBase64) === file.sizeBytes && BASE64.test(file.contentBase64)
  })
  const skippedValid = skippedRows.every((entry) => {
    const skipped = readExactSerializableRecordOrNull(entry, ["name", "reason"])
      ?? readExactSerializableRecordOrNull(entry, ["name", "reason", "sizeBytes"])
    return skipped !== null
      && typeof skipped.name === "string" && skipped.name.length > 0
      && typeof skipped.reason === "string" && Object.hasOwn(SKIP_REASONS, skipped.reason)
      && (!("sizeBytes" in skipped) || (isSize(skipped.sizeBytes)
        && (!limits || skipped.reason !== "too_large" || skipped.sizeBytes > limits.bytes)))
      && (!limits || skipped.reason !== "too_many" || files.length === limits.files)
  })
  if (!filesValid || !skippedValid) return false
  // A cancellation carries nothing: no files, no reasons, nothing cut short.
  return !result.canceled || (files.length === 0 && skippedRows.length === 0 && result.truncated === false)
}
