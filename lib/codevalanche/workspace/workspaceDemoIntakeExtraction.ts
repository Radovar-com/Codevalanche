export type WorkspaceDemoLiteExtractionInput = {
  id: string
  name?: string | null
  description?: string | null
  uri?: string | null
  defaultDevice?: string | null
  interactionSummary?: string | null
  source?: "seeded_demo_store" | "browser_local_custom" | "workspace_reference" | "external_reference" | null
  extractionSummary?: string | null
  extractionLimitations?: readonly string[] | null
}

export type WorkspaceDemoLiteExtraction = {
  referenceId: string
  summary: string
  source?: "seeded_demo_store" | "browser_local_custom" | "workspace_reference" | "external_reference"
  limitations: string[]
}

export function buildWorkspaceDemoLiteExtraction(
  input: WorkspaceDemoLiteExtractionInput,
): WorkspaceDemoLiteExtraction {
  const parsed = parseWorkspaceDemoReference(input.uri)
  const referenceId = parsed.referenceId || normalizeReferenceToken(input.id)
  const source = input.source || parsed.source
  const suppliedSummary = input.extractionSummary?.trim()
  const limitations = [
    "Demo-lite extraction is metadata-only; no browser execution, DOM inspection, event replay, or code import was performed.",
    "Demo evidence can inform interaction flow, but it is not code truth.",
    input.interactionSummary ? null : "No reviewed interaction summary was supplied; behavior details remain reference-level only.",
    ...parsed.limitations,
    ...(input.extractionLimitations || []),
  ].filter((value): value is string => Boolean(value))

  return {
    referenceId,
    source,
    summary: suppliedSummary || buildDemoMetadataSummary({
      referenceId,
      source,
      name: input.name,
      description: input.description,
      defaultDevice: input.defaultDevice,
      interactionSummary: input.interactionSummary,
    }),
    limitations: uniqueStrings(limitations),
  }
}

function parseWorkspaceDemoReference(
  reference?: string | null,
): Pick<WorkspaceDemoLiteExtraction, "referenceId" | "source" | "limitations"> {
  const trimmed = reference?.trim()
  if (!trimmed) {
    return { referenceId: "", source: undefined, limitations: [] }
  }

  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return {
      referenceId: normalizeReferenceToken(trimmed),
      source: "workspace_reference",
      limitations: ["Demo reference is not a URL; treat it as a workspace-local reference token."],
    }
  }

  if (url.protocol === "demo:") {
    return {
      referenceId: normalizeReferenceToken(joinReferenceParts(url.hostname, url.pathname)),
      source: "seeded_demo_store",
      limitations: [],
    }
  }

  if (url.protocol === "workspace:") {
    return {
      referenceId: normalizeReferenceToken(joinReferenceParts(url.hostname, url.pathname)),
      source: "workspace_reference",
      limitations: [],
    }
  }

  if (url.protocol === "http:" || url.protocol === "https:") {
    const localhost = ["localhost", "127.0.0.1", "::1"].includes(url.hostname)
    return {
      referenceId: normalizeReferenceToken(url.pathname.split("/").filter(Boolean).at(-1) || url.hostname),
      source: localhost ? "browser_local_custom" : "external_reference",
      limitations: localhost
        ? ["Local browser demo references require explicit runtime capture before behavior can be trusted."]
        : ["External demo references require explicit review before behavior can be trusted."],
    }
  }

  return {
    referenceId: normalizeReferenceToken(trimmed),
    source: "external_reference",
    limitations: [`Unsupported demo reference protocol ${url.protocol}; treat behavior evidence as low confidence.`],
  }
}

function buildDemoMetadataSummary(input: {
  referenceId: string
  source?: WorkspaceDemoLiteExtraction["source"]
  name?: string | null
  description?: string | null
  defaultDevice?: string | null
  interactionSummary?: string | null
}): string {
  return [
    "Demo reference metadata is available for interaction evidence.",
    `Reference id: ${input.referenceId}.`,
    input.name ? `Name: ${input.name.trim()}.` : null,
    input.description ? `Description: ${input.description.trim()}` : null,
    input.interactionSummary ? `Interaction reference: ${input.interactionSummary.trim()}` : null,
    input.defaultDevice ? `Default device: ${input.defaultDevice.trim()}.` : null,
    input.source ? `Reference source: ${input.source}.` : "Reference source is unspecified.",
    "No browser execution, DOM inspection, event replay, or code import has been performed.",
  ].filter(Boolean).join(" ")
}

function normalizeReferenceToken(value: string): string {
  const normalized = value.trim().replace(/^\/+|\/+$/g, "")
  return normalized || "demo-reference"
}

function joinReferenceParts(...parts: readonly string[]): string {
  return parts
    .map((part) => part.trim().replace(/^\/+|\/+$/g, ""))
    .filter(Boolean)
    .join("/")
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
