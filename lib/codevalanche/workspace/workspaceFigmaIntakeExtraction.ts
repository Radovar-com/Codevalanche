export type WorkspaceFigmaLiteExtractionInput = {
  uri?: string | null
  fileKey?: string | null
  nodeIds?: readonly string[] | null
  extractionSummary?: string | null
  extractionLimitations?: readonly string[] | null
  source?: "figma_url" | "design_file_reference" | "manual_reference" | null
}

export type WorkspaceFigmaLiteExtraction = {
  fileKey?: string
  nodeIds: string[]
  summary: string
  limitations: string[]
  source?: "figma_url" | "design_file_reference" | "manual_reference"
}

export function buildWorkspaceFigmaLiteExtraction(
  input: WorkspaceFigmaLiteExtractionInput,
): WorkspaceFigmaLiteExtraction {
  const parsed = parseWorkspaceFigmaReference(input.uri)
  const fileKey = normalizeOptional(input.fileKey) || parsed.fileKey
  const nodeIds = uniqueStrings([
    ...(input.nodeIds || []).map(normalizeFigmaNodeId),
    ...parsed.nodeIds,
  ]).slice(0, 20)
  const source = input.source || parsed.source
  const suppliedSummary = input.extractionSummary?.trim()
  const limitations = [
    "Figma-lite extraction is URL metadata-only; no Figma API read, frame rendering, component mapping, or style extraction was performed.",
    fileKey ? null : "No Figma file key could be parsed; treat this as a manual design-source reference.",
    nodeIds.length > 0 ? null : "No Figma node-id was provided; selected frame authority remains unresolved.",
    "The workspace source and explicit user instructions remain authoritative for implementation choices.",
    ...parsed.limitations,
    ...(input.extractionLimitations || []),
  ].filter((value): value is string => Boolean(value))

  return {
    fileKey,
    nodeIds,
    summary: suppliedSummary || buildFigmaMetadataSummary({ fileKey, nodeIds, source }),
    limitations: uniqueStrings(limitations),
    source,
  }
}

function parseWorkspaceFigmaReference(
  reference?: string | null,
): Pick<WorkspaceFigmaLiteExtraction, "fileKey" | "nodeIds" | "source" | "limitations"> {
  const trimmed = reference?.trim()
  if (!trimmed) {
    return { nodeIds: [], source: undefined, limitations: [] }
  }

  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return {
      nodeIds: [],
      source: "manual_reference",
      limitations: ["Figma reference is not a URL; only manual metadata can be trusted."],
    }
  }

  const host = url.hostname.toLowerCase()
  if (host !== "figma.com" && !host.endsWith(".figma.com")) {
    return {
      nodeIds: [],
      source: "design_file_reference",
      limitations: ["Reference URL is not on figma.com; treat it as an external design-file reference."],
    }
  }

  const parts = url.pathname.split("/").filter(Boolean)
  const fileKey = extractFigmaFileKey(parts)
  const nodeIds = url.searchParams
    .getAll("node-id")
    .flatMap((value) => value.split(","))
    .map(normalizeFigmaNodeId)
    .filter(Boolean)

  return {
    fileKey,
    nodeIds: uniqueStrings(nodeIds).slice(0, 20),
    source: "figma_url",
    limitations: [],
  }
}

function extractFigmaFileKey(pathParts: readonly string[]): string | undefined {
  for (const marker of ["file", "design", "proto", "board"]) {
    const markerIndex = pathParts.indexOf(marker)
    const candidate = markerIndex >= 0 ? pathParts[markerIndex + 1] : undefined
    if (candidate) return candidate
  }
  return undefined
}

function buildFigmaMetadataSummary(input: {
  fileKey?: string
  nodeIds: readonly string[]
  source?: WorkspaceFigmaLiteExtraction["source"]
}): string {
  const keySummary = input.fileKey
    ? `File key "${input.fileKey}" was parsed from the explicit reference.`
    : "No file key was parsed from the explicit reference."
  const nodeSummary = input.nodeIds.length > 0
    ? `Selected Figma node IDs: ${input.nodeIds.join(", ")}.`
    : "No selected Figma node ID was parsed."
  const sourceSummary = input.source ? `Reference source is ${input.source}.` : "Reference source is unspecified."

  return [
    "Figma reference metadata is available for design-source, visual, and layout evidence.",
    keySummary,
    nodeSummary,
    sourceSummary,
    "No Figma API read, frame rendering, component mapping, or style extraction has been performed.",
  ].join(" ")
}

function normalizeFigmaNodeId(value: string): string {
  return value.trim().replaceAll("-", ":")
}

function normalizeOptional(value?: string | null): string | undefined {
  const trimmed = value?.trim()
  return trimmed || undefined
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
