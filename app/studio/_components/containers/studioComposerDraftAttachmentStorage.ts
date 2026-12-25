import type { StudioChatPendingAttachment } from "@/app/studio/_state/studioReducer"
import {
  buildStoredChatAttachmentPreviewUrl,
  isPreviewableStoredChatAttachmentMimeType,
  STUDIO_CHAT_TEXT_ATTACHMENT_PROMPT_PREVIEW_MAX_CHARS,
} from "./studioChatAttachmentModel.ts"

/**
 * A file the saved draft names by its SERVER id comes back ready.
 *
 * Only uploaded files are ever saved (`serializeComposerDraftForStorage` keeps
 * `ready` chips with an id), so a stored entry IS a file the server holds. It
 * used to come back as an error chip ("Reattach this file before submitting the
 * restored draft."), and a send skipped error chips: switching project or
 * conversation and coming back turned good files into red chips that were left
 * behind (owner, 9 Oct 2026: 2 of 4 pasted images never reached the model). If
 * the server has since lost the file, the send names it (`attachment_not_found`)
 * instead of dropping it, so trusting the id loses nothing.
 */
export function normalizeStoredComposerDraftAttachment(value: unknown, workspaceId?: string): StudioChatPendingAttachment | null {
  if (!value || typeof value !== "object") return null
  const candidate = value as Partial<StudioChatPendingAttachment>
  if (!candidate.id || !candidate.localId || !candidate.batchId || !candidate.fileName || !candidate.mimeType) {
    return null
  }
  const counts = candidate.largePaste
  const largePaste = counts && [counts.charCount, counts.lineCount, counts.byteCount]
    .every(count => Number.isSafeInteger(count) && count >= 0)
    ? { charCount: counts.charCount, lineCount: counts.lineCount, byteCount: counts.byteCount }
    : undefined
  return {
    localId: candidate.localId,
    id: candidate.id,
    batchId: candidate.batchId,
    fileName: candidate.fileName,
    mimeType: candidate.mimeType,
    sizeBytes: typeof candidate.sizeBytes === "number" ? candidate.sizeBytes : 0,
    kind: candidate.kind === "document" ? "document" : "image",
    previewUrl: workspaceId && isPreviewableStoredChatAttachmentMimeType(candidate.mimeType)
      ? buildStoredChatAttachmentPreviewUrl(workspaceId, candidate.id)
      : null,
    previewText: typeof candidate.previewText === "string"
      ? candidate.previewText.slice(0, STUDIO_CHAT_TEXT_ATTACHMENT_PROMPT_PREVIEW_MAX_CHARS)
      : null,
    status: "ready",
    error: null,
    ...(largePaste ? { largePaste } : {}),
  }
}

/**
 * The uploaded files a person took out of a draft's upload batch.
 *
 * The server keeps them and counts them against the batch's 12 places until an
 * upload names them as removed. That list used to live in the window only, so a
 * reopened draft with no file in it was refused a new one (23 Dec 2026).
 */
export type StudioChatRemovedAttachments = { batchId: string; ids: string[] }

export function readStoredRemovedAttachments(value: unknown): { removedAttachments?: StudioChatRemovedAttachments } {
  if (!value || typeof value !== "object" || !("batchId" in value) || !("ids" in value)) return {}
  const { batchId, ids } = value
  return typeof batchId === "string" && batchId && Array.isArray(ids) && ids.length > 0 && ids.every((id) => typeof id === "string" && id)
    ? { removedAttachments: { batchId, ids: [...ids] } } : {}
}

export function serializeStoredAttachment(attachment: StudioChatPendingAttachment) {
  return {
    ...attachment,
    previewUrl: null,
    previewText: typeof attachment.previewText === "string"
      ? attachment.previewText.slice(0, STUDIO_CHAT_TEXT_ATTACHMENT_PROMPT_PREVIEW_MAX_CHARS)
      : null,
    error: null,
  }
}
