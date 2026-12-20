export type WorkspaceImageLiteExtractionInput = {
  fileName: string
  mimeType: string
  sizeBytes: number
  extractionSummary?: string | null
  extractionLimitations?: readonly string[] | null
}

export type WorkspaceImageLiteExtraction = {
  summary: string
  limitations: string[]
}

export function buildWorkspaceImageLiteExtraction(
  input: WorkspaceImageLiteExtractionInput,
): WorkspaceImageLiteExtraction {
  const suppliedSummary = input.extractionSummary?.trim()
  const limitations = [
    ...(suppliedSummary ? [] : [
      "Image-lite extraction is metadata-only; no OCR, object detection, or component inference was performed.",
    ]),
    ...classifyImageSizeLimitations(input.sizeBytes),
    ...classifyImageMimeLimitations(input.mimeType),
    ...(input.extractionLimitations || []),
  ]

  return {
    summary: suppliedSummary || [
      `Image reference "${normalizeImageFileName(input.fileName)}" is available as ${describeImageMimeType(input.mimeType)} metadata-only visual/layout evidence.`,
      `Recorded size is ${formatImageSize(input.sizeBytes)}.`,
      "No OCR, object detection, component mapping, or interaction inference has been performed.",
    ].join(" "),
    limitations: uniqueStrings(limitations),
  }
}

export function inferImageMimeTypeFromReference(reference: string): string {
  const cleanReference = reference.toLowerCase().split(/[?#]/)[0] || ""
  if (cleanReference.endsWith(".jpg") || cleanReference.endsWith(".jpeg")) return "image/jpeg"
  if (cleanReference.endsWith(".webp")) return "image/webp"
  if (cleanReference.endsWith(".gif")) return "image/gif"
  if (cleanReference.endsWith(".svg")) return "image/svg+xml"
  return "image/png"
}

function classifyImageSizeLimitations(sizeBytes: number): string[] {
  if (sizeBytes <= 0) {
    return ["Image file has no recorded size; treat visual extraction as low confidence."]
  }
  if (sizeBytes < 1024) {
    return ["Image file is very small; treat visual extraction as low confidence."]
  }
  if (sizeBytes < 4096) {
    return ["Image file is small; treat visual extraction as coarse visual evidence."]
  }
  return []
}

function classifyImageMimeLimitations(mimeType: string): string[] {
  if (mimeType.toLowerCase() === "image/svg+xml") {
    return ["SVG attachments are treated as static visual references, not as authoritative component source code."]
  }
  return []
}

function describeImageMimeType(mimeType: string): string {
  const normalized = mimeType.trim().toLowerCase()
  if (!normalized) return "image"
  return normalized
}

function formatImageSize(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${sizeBytes} bytes`
  const kib = sizeBytes / 1024
  if (kib < 1024) return `${Number(kib.toFixed(kib >= 10 ? 0 : 1))} KiB`
  const mib = kib / 1024
  return `${Number(mib.toFixed(mib >= 10 ? 0 : 1))} MiB`
}

function normalizeImageFileName(fileName: string): string {
  return fileName.trim().replace(/\s+/g, " ")
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const unique: string[] = []
  for (const value of values) {
    const normalized = value.trim()
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    unique.push(normalized)
  }
  return unique
}
