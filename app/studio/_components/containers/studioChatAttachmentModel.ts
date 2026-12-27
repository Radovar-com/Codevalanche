import { StudioContainerError } from "./studioContainerErrors.ts"

/**
 * Attachment rules for Codevalanche Studio chat: supported MIME types, size
 * limits, image preparation/compression, preview URL rules, and the
 * mapping from persisted run attachments back to pending-composer shape.
 *
 * Pure rules live here so the chat container only orchestrates. Browser
 * APIs (FileReader, Image, canvas) are referenced at call time only, so
 * the module stays importable under the Node test runner.
 */

import type { StudioChatPendingAttachment } from "@/app/studio/_state/studioReducer"
import type { CodevalancheWorkspaceAgentLoopRun } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import type { CodevalancheWorkspaceConversationEntry } from "../../../../lib/codevalanche/workspace/schemas/delivery.ts"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys.ts"
import { CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT } from "../../../../lib/codevalanche/workspace/schemas/shared.ts"
import { attachmentPolicy } from "../../../../lib/agent/codevalancheChatAttachments.ts"
import { workspaceAttachmentUrl } from "../../../../lib/agent/codevalancheWorkspaceAttachments.ts"

export type StoredStudioChatAttachmentSummary = {
  id?: string | null
  batchId?: string | null
  fileName: string
  mimeType: string
  sizeBytes: number
  kind: "image" | "document"
}

// One cap, one source. fc8d7c1e5 raised the shared chat attachment cap and
// this composer copy stayed at 8, so the picker refused files that storage,
// the native execution door and the durable queue all accept.
export const STUDIO_CHAT_ATTACHMENT_MAX_COUNT = CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT
export const STUDIO_CHAT_ATTACHMENT_MAX_BYTES = attachmentPolicy.upload.limits.file.value
export const STUDIO_CHAT_ATTACHMENT_MAX_BYTES_LABEL = "10 MB"
export const STUDIO_CHAT_TEXT_ATTACHMENT_PROMPT_PREVIEW_MAX_CHARS = 12_000
const STUDIO_CHAT_IMAGE_MAX_EDGE_PX = 2048
const STUDIO_CHAT_IMAGE_JPEG_QUALITY = 0.85
const STUDIO_CHAT_PLACEHOLDER_IMAGE_MAX_BYTES = 512
export const STUDIO_CHAT_IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp"])
const STUDIO_CHAT_DOCUMENT_MIME_TYPES = new Set(["application/pdf", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "image/svg+xml", "application/svg+xml", "text/plain", "text/markdown", "text/x-markdown", "application/markdown", "application/json"])
/**
 * Code/data files travel as `text/plain` (the transport type every Codevalanche
 * route already supports) while keeping their real file names, so native runs
 * receive `app.ts`, `seed.yaml`, etc. verbatim. This list must mirror the
 * server matrix in `CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MIME_EXTENSIONS`.
 */
const STUDIO_CHAT_TEXTUAL_CODE_DATA_EXTENSIONS = [".yaml", ".yml", ".xml", ".csv", ".log", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".css", ".html", ".sql", ".toml"] as const
export const STUDIO_CHAT_ATTACHMENT_EXTENSION_MIME_TYPES = new Map([[".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"], [".webp", "image/webp"], [".svg", "image/svg+xml"], [".pdf", "application/pdf"], [".docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"], [".txt", "text/plain"], [".md", "text/markdown"], [".markdown", "text/markdown"], [".json", "application/json"], ...STUDIO_CHAT_TEXTUAL_CODE_DATA_EXTENSIONS.map((extension) => [extension, "text/plain"] as const)])

export type PreparedStudioChatAttachment = Pick<
  NonNullable<CodevalancheWorkspaceConversationEntry["attachments"]>[number],
  "fileName" | "mimeType" | "sizeBytes" | "kind"
> & {
  contentBase64: string
  previewUrl: string | null
  previewText: string | null
}

export function buildStudioChatAttachmentBatchId() {
  const id = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`
  return `cab_${id.replace(/[^A-Za-z0-9_-]+/g, "_")}`
}

export function resolveStudioChatAttachmentMimeType(file: File) {
  const explicitMimeType = file.type.trim().toLowerCase()
  if (STUDIO_CHAT_IMAGE_MIME_TYPES.has(explicitMimeType) || STUDIO_CHAT_DOCUMENT_MIME_TYPES.has(explicitMimeType)) {
    if (explicitMimeType === "application/svg+xml") {
      return "image/svg+xml"
    }
    return explicitMimeType
  }

  const lowerName = file.name.toLowerCase()
  for (const [extension, mimeType] of STUDIO_CHAT_ATTACHMENT_EXTENSION_MIME_TYPES) {
    if (lowerName.endsWith(extension)) {
      return mimeType
    }
  }
  return null
}

export function isOversizedNonImageStudioChatAttachment(file: File) {
  const mimeType = resolveStudioChatAttachmentMimeType(file)
  return Boolean(mimeType && !STUDIO_CHAT_IMAGE_MIME_TYPES.has(mimeType) && file.size > STUDIO_CHAT_ATTACHMENT_MAX_BYTES)
}

function getFileExtension(fileName: string) {
  return /\.[^.]+$/.exec(fileName.trim().toLowerCase())?.[0] || ""
}

/**
 * What this model refuses and fails with, as Studio keys (#194, 13 Oct 2026).
 * The model is in the reducer's streaming-commit graph, so it must not reach the
 * translator; it used to throw English sentences that the composer matched back
 * to keys by their exact text, and any path that skipped the match printed the
 * English. It throws the KEY now, and `localizeStudioChatAttachmentError`
 * (studioChatAttachmentRejection.ts) says it in the reader's language where it
 * is shown. `{limit}` is the only value any of them carries.
 */
export const STUDIO_CHAT_ATTACHMENT_MODEL_MESSAGE_KEYS = [
  "studio.attachment.figmaUnsupported",
  "studio.attachment.docUnsupported",
  "studio.attachment.supportedTypes",
  "studio.attachment.overLimit",
  "studio.attachment.tinyClipboardImage",
  "studio.attachment.prepareImageFailed",
  "studio.attachment.tooLargeAfterCompression",
  "studio.attachment.readImageFailed",
  "studio.attachment.decodeImageFailed",
  "studio.attachment.compressImageFailed",
] as const satisfies readonly CodevalancheStudioLocaleKey[]

export type StudioChatAttachmentModelMessageKey = (typeof STUDIO_CHAT_ATTACHMENT_MODEL_MESSAGE_KEYS)[number]

export function isStudioChatAttachmentModelMessageKey(value: string): value is StudioChatAttachmentModelMessageKey {
  return (STUDIO_CHAT_ATTACHMENT_MODEL_MESSAGE_KEYS as readonly string[]).includes(value)
}

export function formatUnsupportedStudioChatAttachmentMessage(files: File[]): StudioChatAttachmentModelMessageKey {
  if (files.some((file) => getFileExtension(file.name) === ".fig")) {
    return "studio.attachment.figmaUnsupported"
  }
  if (files.some((file) => getFileExtension(file.name) === ".doc")) {
    return "studio.attachment.docUnsupported"
  }
  return "studio.attachment.supportedTypes"
}

/**
 * When preparing or uploading a large paste fails, the clipboard content must
 * come back into the composer instead of being lost with the failed chip.
 */
export function buildStudioLargePasteRecoveryPrompt(currentPrompt: string, pastedText: string) {
  if (!currentPrompt.trim()) return pastedText
  return `${currentPrompt.replace(/\s+$/, "")}\n\n${pastedText}`
}

/**
 * Drivers whose runtime is a local server. A local model reads an image only
 * when the host started it with its vision adapter (mmproj) and says so on the
 * model row (`seesImages`); every other local model is told the file was
 * attached and that it could not be read. 14 Dec 2026 (1.1.84): the rule
 * named every local model text-only, so Qwen4, which reads images since
 * 1.1.83, still showed the warning.
 * Mirrors `LOCAL_DRIVER_IDS` in `lib/ai/codevalancheHarnessRegistry.ts`.
 */
const STUDIO_CHAT_TEXT_ONLY_LOCAL_DRIVER_IDS = ["creator-local", "lmstudio", "openai-compatible-local"] as const

export type StudioChatAttachmentCapabilityNoticeCode = "localModelCannotSeeImages"

export function isStudioChatTextOnlyLocalModelId(modelId: string | null | undefined): boolean {
  const driverId = (modelId || "").split(":", 1)[0]?.trim().toLowerCase() || ""
  return (STUDIO_CHAT_TEXT_ONLY_LOCAL_DRIVER_IDS as readonly string[]).includes(driverId)
}

/**
 * The one honest attach-time capability warning the product can make: a local
 * model cannot see an image. It is a NOTICE, never a rejection — the file is
 * still uploaded, still delivered and still announced to the agent, because a
 * silent drop is the failure mode this exists to prevent.
 */
export function resolveStudioChatAttachmentCapabilityNotice(input: {
  selectedModelId: string | null | undefined
  /** The selected model's row says it reads images (`seesImages`). */
  selectedModelSeesImages?: boolean
  addedKinds: readonly ("image" | "document")[]
}): StudioChatAttachmentCapabilityNoticeCode | null {
  if (!input.addedKinds.includes("image") || input.selectedModelSeesImages) return null
  return isStudioChatTextOnlyLocalModelId(input.selectedModelId) ? "localModelCannotSeeImages" : null
}

/**
 * Effective capability notice for the current draft: covers BOTH uploaded image
 * files AND browser preview annotation screenshot chips (`[1 img]`), and stays
 * reactive when the user switches the model picker to or from a text-only local
 * runtime (e.g. Qwen local) after attaching an image.
 */
export function resolveStudioChatEffectiveAttachmentCapabilityNotice(input: {
  selectedModelId: string | null | undefined
  selectedDriverId?: string | null | undefined
  /** The selected model's row says it reads images (`seesImages`). */
  selectedModelSeesImages?: boolean
  pendingImageCount: number
  annotationImageCount: number
  explicitNotice: StudioChatAttachmentCapabilityNoticeCode | null
  dismissed?: boolean
}): StudioChatAttachmentCapabilityNoticeCode | null {
  const normalizedDriver = (input.selectedDriverId || "").trim().toLowerCase()
  const isTextOnlyLocal =
    isStudioChatTextOnlyLocalModelId(input.selectedModelId)
    || (STUDIO_CHAT_TEXT_ONLY_LOCAL_DRIVER_IDS as readonly string[]).includes(normalizedDriver)
  if (!isTextOnlyLocal || input.selectedModelSeesImages) return null
  if (input.pendingImageCount > 0 || input.annotationImageCount > 0) {
    return input.dismissed ? null : "localModelCannotSeeImages"
  }
  return input.explicitNotice
}

export async function prepareStudioChatAttachment(file: File): Promise<PreparedStudioChatAttachment> {
  const mimeType = resolveStudioChatAttachmentMimeType(file)
  if (!mimeType) {
    throw new StudioContainerError(formatUnsupportedStudioChatAttachmentMessage([file]))
  }
  if (!STUDIO_CHAT_IMAGE_MIME_TYPES.has(mimeType)) {
    if (file.size > STUDIO_CHAT_ATTACHMENT_MAX_BYTES) {
      throw new StudioContainerError("studio.attachment.overLimit" satisfies StudioChatAttachmentModelMessageKey)
    }
    const dataUrl = await readFileAsDataUrl(file, mimeType)
    const previewText = isInlineTextStudioChatDocumentMimeType(mimeType)
      ? (await file.text()).slice(0, STUDIO_CHAT_TEXT_ATTACHMENT_PROMPT_PREVIEW_MAX_CHARS)
      : null
    const previewBlob = isPreviewableStudioChatDocumentMimeType(mimeType)
      ? file.slice(0, file.size, mimeType)
      : null
    return {
      fileName: file.name || "attachment",
      mimeType,
      contentBase64: dataUrl.split(",", 2)[1] || "",
      sizeBytes: file.size,
      previewUrl: previewBlob ? URL.createObjectURL(previewBlob) : null,
      previewText,
      kind: "document",
    }
  }

  const originalDataUrl = await readFileAsDataUrl(file, mimeType)
  const image = await loadImageElement(originalDataUrl)
  if (isLikelyPlaceholderClipboardImage(file, image)) {
    throw new StudioContainerError("studio.attachment.tinyClipboardImage" satisfies StudioChatAttachmentModelMessageKey)
  }

  const originalBlob = file.type === mimeType ? file : file.slice(0, file.size, mimeType)
  const originalPreviewUrl = URL.createObjectURL(originalBlob)
  const originalBase64 = originalDataUrl.split(",", 2)[1] || ""
  const originalResult = {
    fileName: resolveStudioChatImageUploadName(file.name, mimeType),
    mimeType,
    contentBase64: originalBase64,
    previewUrl: originalPreviewUrl,
    previewText: null,
    sizeBytes: file.size,
    kind: "image" as const,
  }
  if (file.size <= STUDIO_CHAT_ATTACHMENT_MAX_BYTES) {
    return originalResult
  }

  const compressed = await compressImageAttachment(image, mimeType)
  if (!compressed) {
    URL.revokeObjectURL(originalPreviewUrl)
    throw new StudioContainerError("studio.attachment.prepareImageFailed" satisfies StudioChatAttachmentModelMessageKey)
  }

  const finalMimeType = compressed.mimeType
  const blob = compressed.blob
  const canUseOriginal = file.size <= STUDIO_CHAT_ATTACHMENT_MAX_BYTES
  if (blob.size > STUDIO_CHAT_ATTACHMENT_MAX_BYTES && !canUseOriginal) {
    URL.revokeObjectURL(originalPreviewUrl)
    throw new StudioContainerError("studio.attachment.tooLargeAfterCompression" satisfies StudioChatAttachmentModelMessageKey)
  }

  const finalBlob = blob.size > file.size && canUseOriginal
    ? originalBlob
    : blob
  const finalDataUrl = finalBlob === originalBlob
    ? originalDataUrl
    : await readBlobAsDataUrl(finalBlob)
  const previewUrl = finalBlob === originalBlob
    ? originalPreviewUrl
    : URL.createObjectURL(finalBlob)
  if (previewUrl !== originalPreviewUrl) {
    URL.revokeObjectURL(originalPreviewUrl)
  }
  return {
    fileName: finalMimeType === "image/jpeg" ? replaceFileExtension(file.name, "jpg") : file.name,
    mimeType: finalMimeType,
    contentBase64: finalDataUrl.split(",", 2)[1] || "",
    previewUrl,
    previewText: null,
    sizeBytes: finalBlob.size,
    kind: "image",
  }
}

/**
 * A browser calls `.jfif`, `.pjpeg` and `.pjp` JPEG too, but the engine keeps a JPEG only as `.jpg` or
 * `.jpeg`: the same bytes are sent under the name it takes.
 */
function resolveStudioChatImageUploadName(fileName: string, mimeType: string) {
  if (!fileName) return getDefaultImageAttachmentFileName(mimeType)
  return mimeType === "image/jpeg" && /\.(?:jfif|pjpeg|pjp)$/iu.test(fileName.trim()) ? replaceFileExtension(fileName, "jpg") : fileName
}

function getDefaultImageAttachmentFileName(mimeType: string) {
  return mimeType === "image/jpeg" ? "screenshot.jpg" : mimeType === "image/webp" ? "screenshot.webp" : "screenshot.png"
}

export function isLikelyPlaceholderClipboardImage(file: File, image: HTMLImageElement) {
  return file.type.startsWith("image/") &&
    file.size > 0 &&
    file.size <= STUDIO_CHAT_PLACEHOLDER_IMAGE_MAX_BYTES &&
    image.naturalWidth <= 2 &&
    image.naturalHeight <= 2
}

export function mapRunAttachmentsToPendingAttachments(
  run: CodevalancheWorkspaceAgentLoopRun,
  workspaceId: string,
): StudioChatPendingAttachment[] {
  return mapStoredChatAttachmentsToPendingAttachments(run.attachments, workspaceId)
}

export function mapStoredChatAttachmentsToPendingAttachments(
  attachments: readonly StoredStudioChatAttachmentSummary[],
  workspaceId: string,
): StudioChatPendingAttachment[] {
  return attachments.flatMap((attachment) => attachment.id && attachment.batchId ? [{
    localId: attachment.id,
    id: attachment.id,
    batchId: attachment.batchId,
    fileName: attachment.fileName,
    mimeType: attachment.mimeType,
    sizeBytes: attachment.sizeBytes,
    kind: attachment.kind,
    status: "ready",
    error: null,
    previewUrl: isPreviewableStoredChatAttachmentMimeType(attachment.mimeType)
      ? buildStoredChatAttachmentPreviewUrl(workspaceId, attachment.id)
      : null,
    previewText: null,
  }] : [])
}

export function isPreviewableStoredChatAttachmentMimeType(mimeType: string) {
  return STUDIO_CHAT_IMAGE_MIME_TYPES.has(mimeType) || isPreviewableStudioChatDocumentMimeType(mimeType)
}

function isPreviewableStudioChatDocumentMimeType(mimeType: string) {
  return mimeType === "text/plain" ||
    mimeType === "text/markdown" ||
    mimeType === "application/json" ||
    mimeType === "application/pdf" ||
    mimeType === "image/svg+xml" ||
    mimeType === "application/svg+xml"
}

export function isInlineTextStudioChatDocumentMimeType(mimeType: string) {
  const normalized = mimeType.trim().toLowerCase()
  return normalized === "text/plain" ||
    normalized === "text/markdown" ||
    normalized === "text/x-markdown" ||
    normalized === "application/markdown" ||
    normalized === "application/json"
}

export function buildStoredChatAttachmentPreviewUrl(workspaceId: string, attachmentId?: string | null) {
  if (!workspaceId || !attachmentId) {
    return null
  }
  return workspaceAttachmentUrl(workspaceId, attachmentId)
}

function readFileAsDataUrl(file: File, mimeType?: string) {
  if (!mimeType || file.type === mimeType) {
    return readBlobAsDataUrl(file)
  }
  return readBlobAsDataUrl(file.slice(0, file.size, mimeType))
}

function readBlobAsDataUrl(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ""))
    // The browser's own reason is a technical English sentence; the reader gets ours.
    reader.onerror = () => reject(new Error("studio.attachment.readImageFailed" satisfies StudioChatAttachmentModelMessageKey))
    reader.readAsDataURL(blob)
  })
}

function loadImageElement(dataUrl: string) {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error("studio.attachment.decodeImageFailed" satisfies StudioChatAttachmentModelMessageKey))
    image.src = dataUrl
  })
}

async function compressImageAttachment(image: HTMLImageElement, mimeType: string) {
  const canvas = document.createElement("canvas")
  const scale = Math.min(1, STUDIO_CHAT_IMAGE_MAX_EDGE_PX / Math.max(image.naturalWidth, image.naturalHeight))
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
  const context = canvas.getContext("2d")
  if (!context) return null
  context.drawImage(image, 0, 0, canvas.width, canvas.height)
  const outputMimeType = mimeType === "image/png" ? "image/png" : "image/jpeg"
  const blob = await new Promise<Blob | null>((resolve) => {
    canvas.toBlob(resolve, outputMimeType, STUDIO_CHAT_IMAGE_JPEG_QUALITY)
  })
  if (!blob) {
    throw new StudioContainerError("studio.attachment.compressImageFailed" satisfies StudioChatAttachmentModelMessageKey)
  }
  return {
    blob,
    mimeType: outputMimeType,
  }
}

function replaceFileExtension(fileName: string, nextExtension: string) {
  const basename = fileName.replace(/\.[^.]+$/, "")
  return `${basename || "attachment"}.${nextExtension}`
}
