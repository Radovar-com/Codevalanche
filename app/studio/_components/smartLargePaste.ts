import { translateCodevalancheStudio } from "../../../lib/localization/codevalancheStudioLocalization.ts" // Lot G — G1 (UI-13 remainder)
import { formatCodevalanchePastedTextAttachmentFileName } from "../../../lib/codevalanche/workspace/codevalanchePastedTextAttachment.ts"

export const STUDIO_SMART_LARGE_PASTE_MIN_CHARS = 5000
const SMART_LARGE_PASTE_PREVIEW_MAX_CHARS = 900
const SMART_LARGE_PASTE_PREVIEW_MAX_LINES = 12

export type StudioSmartLargePasteContext = {
  fileName: string
  mimeType: "text/markdown" | "text/plain"
  content: string
  charCount: number
  lineCount: number
  summary: string
  preview: string
}

export function detectStudioSmartLargePaste(
  text: string,
  now: Date = new Date(),
): StudioSmartLargePasteContext | null {
  const content = text.replace(/\r\n/g, "\n")
  const trimmed = content.trim()
  if (trimmed.length < STUDIO_SMART_LARGE_PASTE_MIN_CHARS) {
    return null
  }

  const lineCount = content.length === 0 ? 0 : content.split("\n").length
  const { fileName, mimeType } = buildStudioLargePasteFileIdentity(trimmed, now)
  const preview = buildLargePastePreview(trimmed)
  const summary = [
    // Lot G — G1 (UI-13 remainder): the reader's words, plural and digit grouping.
    translateCodevalancheStudio("studio.controls.paste.contextAttachment"),
    translateCodevalancheStudio("studio.controls.paste.charCount", { count: trimmed.length }),
    translateCodevalancheStudio("studio.remaining.changedFiles.lineCount", { count: lineCount }),
  ].join(" - ")

  return {
    fileName,
    mimeType,
    content: trimmed,
    charCount: trimmed.length,
    lineCount,
    summary,
    preview,
  }
}

/**
 * File identity for a collapsed paste, split out so a caller that decides with
 * `decideStudioComposerPaste` still names and types the file exactly the way
 * `detectStudioSmartLargePaste` always has. One naming rule, two callers.
 */
export function buildStudioLargePasteFileIdentity(
  text: string,
  now: Date = new Date(),
): { fileName: string; mimeType: StudioSmartLargePasteContext["mimeType"] } {
  const trimmed = text.replace(/\r\n/g, "\n").trim()
  const mimeType = inferLargePasteMimeType(trimmed)
  const extension = mimeType === "text/markdown" ? "md" : "txt"
  // #140: the one naming rule the server reads back to deliver the paste as
  // words of the turn (`codevalanchePastedTextAttachment.ts`).
  return { fileName: formatCodevalanchePastedTextAttachmentFileName(now, extension), mimeType }
}

function inferLargePasteMimeType(text: string): StudioSmartLargePasteContext["mimeType"] {
  const markdownSignals = [
    /^#{1,6}\s+\S/m,
    /^[-*]\s+\S/m,
    /^```/m,
    /\|[^\n]+\|/,
    /^\s{0,3}>\s+\S/m,
  ]
  if (markdownSignals.some((signal) => signal.test(text))) {
    return "text/markdown"
  }
  return "text/plain"
}

function buildLargePastePreview(text: string) {
  const lines = text.split("\n").slice(0, SMART_LARGE_PASTE_PREVIEW_MAX_LINES)
  const preview = lines.join("\n")
  if (preview.length <= SMART_LARGE_PASTE_PREVIEW_MAX_CHARS) {
    return preview
  }
  return `${preview.slice(0, SMART_LARGE_PASTE_PREVIEW_MAX_CHARS).trimEnd()}...`
}

