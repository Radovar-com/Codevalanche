/**
 * The sentence the composer shows when files are refused before upload.
 *
 * Kept apart from studioChatAttachmentModel: that model is part of the
 * reducer's streaming-commit graph (studioConversationChatState imports it),
 * and the translator must not ride along into every streamed chunk. Only the
 * attachments hook, which runs on a user's drop or pick, reads this.
 */

import {
  formatUnsupportedStudioChatAttachmentMessage,
  isStudioChatAttachmentModelMessageKey,
  STUDIO_CHAT_ATTACHMENT_MAX_BYTES_LABEL,
  STUDIO_CHAT_ATTACHMENT_MAX_COUNT,
} from "./studioChatAttachmentModel.ts"
import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import type { ApplicationErrorInfo } from "../../../../lib/errors/applicationError.ts"
import { RATE_LIMIT_EXCEEDED_ERROR_INFO } from "../../../../lib/security/rateLimitError.ts"
import { presentCodevalancheLimitError } from "./codevalancheDesktopLimitErrorPresentation.ts"

export function resolveStudioChatAttachmentRejectionMessage(input: {
  unsupportedFiles: File[]
  oversizedFiles: File[]
  tooMany: boolean
}) {
  if (input.tooMany) {
    return studioT("studio.attachment.tooMany", { count: STUDIO_CHAT_ATTACHMENT_MAX_COUNT })
  }
  if (input.oversizedFiles.length > 0) {
    return input.oversizedFiles.length === 1
      ? readOversizedFileMessage(input.oversizedFiles[0]?.name)
      : studioT("studio.attachment.someOverLimit", { limit: STUDIO_CHAT_ATTACHMENT_MAX_BYTES_LABEL })
  }
  if (input.unsupportedFiles.length > 0) {
    if (input.unsupportedFiles.length > 1) return studioT("studio.attachment.someUnsupported")
    const reason = formatUnsupportedStudioChatAttachmentMessage(input.unsupportedFiles)
    return reason === "studio.attachment.supportedTypes"
      ? studioT("studio.composer.attachment.typeNotSupported")
      : studioT(reason)
  }
  return null
}

function readOversizedFileMessage(name: string | undefined): string {
  return name
    ? studioT("studio.attachment.namedOverLimit", { name, limit: STUDIO_CHAT_ATTACHMENT_MAX_BYTES_LABEL })
    : studioT("studio.attachment.overLimit", { limit: STUDIO_CHAT_ATTACHMENT_MAX_BYTES_LABEL })
}

/**
 * The attachment model is in the streaming-commit graph, so it cannot reach the
 * translator: it refuses and fails with a Studio key (#194), and this says that
 * key in the reader's language where the composer shows it. Anything else --
 * a server's reason -- comes back exactly as written.
 */
export function localizeStudioChatAttachmentError(message: string, errorInfo?: ApplicationErrorInfo, code?: string): string {
  if (message === "rate_limit_exceeded" || errorInfo?.area === "limits") {
    return presentCodevalancheLimitError(errorInfo?.area === "limits" ? errorInfo : RATE_LIMIT_EXCEEDED_ERROR_INFO)
  }
  if (isStudioChatAttachmentModelMessageKey(message)) return studioT(message, { limit: STUDIO_CHAT_ATTACHMENT_MAX_BYTES_LABEL })
  // The list of stored files could not be read: whatever the words, the file did not go up.
  if (code === "parse_error") return studioT("studio.attachment.uploadFailed")
  return localizeKnownServerAttachmentRefusal(message) ?? message
}

/**
 * The upload route's own refusals (`chat-attachments`, Node's and the native
 * runtime's, byte for byte) read in the reader's language through the sentences
 * the composer already has. An internal one (a lock, an index) is one plain
 * "could not upload"; a reason this table does not know is returned as written.
 */
const SERVER_ATTACHMENT_TOO_LARGE = "Attachment is too large. Keep files under 10 MB."
const SERVER_ATTACHMENT_TYPES = "Studio chat attachments support PNG, JPEG, WebP, SVG, PDF, DOCX, TXT, JSON, and Markdown files."
const SERVER_ATTACHMENT_TOO_MANY = "A chat prompt can include at most 12 attachments."
const SERVER_ATTACHMENT_INTERNAL: ReadonlySet<string> = new Set([
  "Attachment file name is required.",
  "Attachment content cannot be empty.",
  "Attachment batch id is invalid.",
  "Workspace path is not allowed.",
  "Chat attachment index could not be parsed.",
  "Attachment lock was lost.",
  "Attachment index write failed.",
  "Attachment write failed.",
])
const SERVER_ATTACHMENT_EXTENSION_MISMATCH = /^Attachment ".*": extension \..+ does not match the declared type .+\. Expected .+\.$/u

function localizeKnownServerAttachmentRefusal(message: string): string | null {
  if (message === SERVER_ATTACHMENT_TOO_LARGE) return studioT("studio.attachment.overLimit", { limit: STUDIO_CHAT_ATTACHMENT_MAX_BYTES_LABEL })
  if (message === SERVER_ATTACHMENT_TYPES || SERVER_ATTACHMENT_EXTENSION_MISMATCH.test(message)) return studioT("studio.composer.attachment.typeNotSupported")
  if (message === SERVER_ATTACHMENT_TOO_MANY) return studioT("studio.attachment.tooMany", { count: STUDIO_CHAT_ATTACHMENT_MAX_COUNT })
  if (SERVER_ATTACHMENT_INTERNAL.has(message)) return studioT("studio.attachment.uploadFailed")
  // The native route could not reach the project's own data folder to store the file.
  if (message === "attachment_write_failed") return studioT("studio.attachment.saveFailed")
  return null
}
