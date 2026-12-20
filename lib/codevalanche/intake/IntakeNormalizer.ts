import {
  type AuthorityConflict,
  type ExtractedFacetWithProvenance,
  type FidelityMode,
  type IntakeDecision,
  type IntakeMode,
  type ProjectIntake,
  ProjectIntakeSchema,
  type SourceConfidence,
  type SourceEvidence,
  SourceEvidenceSchema,
} from "./ProjectIntake.ts"
import { buildDefaultSourceAuthority } from "./SourceAuthority.ts"
import { mapProjectIntakeToClarificationCandidates } from "./IntakeClarification.ts"

const PROJECT_INTAKE_NORMALIZER_VERSION = "project-intake-mvp-0.1.0"

export type NormalizeProjectIntakeInput = {
  id?: string
  sources: readonly SourceEvidenceInput[]
  primarySource?: ProjectIntake["primarySource"]
  fidelityMode?: FidelityMode
  createdAt?: string
}

export type SourceEvidenceInput = Omit<Partial<SourceEvidence>, "id" | "kind"> & {
  id?: string
  kind: SourceEvidence["kind"]
}

export function normalizeProjectIntake(input: NormalizeProjectIntakeInput): ProjectIntake {
  const sources = input.sources.map((source, index) => normalizeSourceEvidence(source, index))
  if (sources.length === 0) {
    throw new Error("ProjectIntake requires at least one source.")
  }

  const primarySource = input.primarySource || sources[0]?.id
  const fidelityMode = input.fidelityMode || "close"
  const sourceAuthority = buildDefaultSourceAuthority(sources)
  const sourceConfidence = Object.fromEntries(
    sources.map((source) => [source.id, buildSourceConfidence(source)]),
  )
  const authorityConflicts = detectAuthorityConflicts(sources)
  const unresolvedDecisions = buildUnresolvedDecisions(authorityConflicts)
  const extractedFacets = extractSourceFacets({ sources, fidelityMode })

  const clarificationCandidates = mapProjectIntakeToClarificationCandidates({
    sources,
    sourceConfidence,
    authorityConflicts,
    unresolvedDecisions,
  })

  return ProjectIntakeSchema.parse({
    id: input.id || "project-intake",
    sources,
    primarySource,
    sourceAuthority,
    fidelityMode,
    intakeMode: resolveIntakeMode(sources),
    extractedFacets,
    sourceConfidence,
    authorityConflicts,
    unresolvedDecisions,
    clarificationCandidates,
    provenance: {
      normalizerVersion: PROJECT_INTAKE_NORMALIZER_VERSION,
      createdAt: input.createdAt || new Date().toISOString(),
      sourceIds: sources.map((source) => source.id),
      notes: ["Wave 10 minimal normalizer: no source extraction runtime is wired."],
    },
  })
}

function normalizeSourceEvidence(
  input: SourceEvidenceInput,
  index = 0,
): SourceEvidence {
  const id = input.id || `src_${input.kind}_${index + 1}`
  return SourceEvidenceSchema.parse({
    ...input,
    id,
    evidenceRoles: input.evidenceRoles || defaultEvidenceRoles(input.kind),
    limitations: input.limitations || defaultLimitations(input),
  })
}

function buildSourceConfidence(source: SourceEvidence): SourceConfidence {
  const hasContentReference = Boolean(
    source.content.text ||
    source.content.uri ||
    source.content.filePath ||
    source.content.externalId,
  )
  const isLowDetailImage = source.kind === "image" &&
    source.limitations.some((limitation) => /very small|low confidence/i.test(limitation))
  const confidence = source.kind === "template" && !source.explicitSelection
    ? 0.35
    : isLowDetailImage
      ? 0.35
    : hasContentReference
      ? defaultConfidenceForKind(source.kind)
      : 0.4

  return {
    sourceId: source.id,
    confidence,
    reason: isLowDetailImage
      ? "Image source is present, but file detail is too limited for high-confidence visual extraction."
      : hasContentReference
      ? `${source.kind} source has explicit evidence reference.`
      : `${source.kind} source is present but has limited evidence detail.`,
    limitations: source.limitations,
  }
}

function detectAuthorityConflicts(sources: readonly SourceEvidence[]): AuthorityConflict[] {
  const prompt = sources.find((source) => source.kind === "prompt")
  const visualSources = sources.filter((source) => source.kind === "figma" || source.kind === "image")
  const explicitDemo = sources.find((source) => source.kind === "demo" && source.explicitSelection)
  const conflicts: AuthorityConflict[] = []

  if (prompt && visualSources.length > 1) {
    conflicts.push({
      id: "visual-multiple-sources",
      axis: "visual",
      sourceIds: visualSources.map((source) => source.id),
      severity: "warning",
      description: "Multiple visual sources are present; visual authority may need confirmation.",
      requiresClarification: true,
      resolution: "unresolved",
    })
  }

  const explicitTemplates = sources.filter((source) => source.kind === "template" && source.explicitSelection)
  if (explicitTemplates.length > 1) {
    conflicts.push({
      id: "layout-multiple-templates",
      axis: "layout",
      sourceIds: explicitTemplates.map((source) => source.id),
      severity: "blocking",
      description: "Multiple explicit templates cannot all own layout authority.",
      requiresClarification: true,
      resolution: "unresolved",
    })
  }

  if (prompt && explicitDemo) {
    conflicts.push({
      id: "interaction-prompt-demo",
      axis: "interaction",
      sourceIds: [prompt.id, explicitDemo.id],
      severity: "warning",
      description: "Prompt and selected demo both provide interaction evidence; demo is a reference, not code truth.",
      requiresClarification: true,
      resolution: "unresolved",
    })
  }

  return conflicts
}

function buildUnresolvedDecisions(conflicts: readonly AuthorityConflict[]): IntakeDecision[] {
  return conflicts
    .filter((conflict) => conflict.requiresClarification)
    .map((conflict) => ({
      id: `resolve-${conflict.id}`,
      question: conflict.description,
      axis: conflict.axis,
      sourceIds: [...conflict.sourceIds],
      materialToImplementation: conflict.severity === "blocking",
    }))
}

function extractSourceFacets(input: {
  sources: readonly SourceEvidence[]
  fidelityMode: FidelityMode
}): ExtractedFacetWithProvenance[] {
  const facets: ExtractedFacetWithProvenance[] = [{
    id: "facet-fidelity",
    facet: { kind: "fidelity", value: input.fidelityMode },
    sourceId: input.sources[0]?.id || "src_prompt_1",
    confidence: 1,
    evidence: `Requested fidelity mode: ${input.fidelityMode}.`,
    derivationMethod: "system-default",
  }]

  for (const source of input.sources) {
    facets.push({
      id: `facet-source-${source.id}`,
      facet: { kind: "sourceEvidence", value: source.kind },
      sourceId: source.id,
      confidence: source.explicitSelection ? 0.9 : 0.65,
      evidence: `${source.kind} source is present in ProjectIntake.`,
      derivationMethod: source.kind === "template"
        ? "template-metadata"
        : source.kind === "demo"
          ? "demo-metadata"
          : source.kind === "image" || source.kind === "figma"
            ? "visual-extraction"
            : "semantic-extraction",
    })
  }

  return facets
}

function resolveIntakeMode(sources: readonly SourceEvidence[]): IntakeMode {
  const kinds = new Set(sources.map((source) => source.kind))
  const nonPromptKinds = [...kinds].filter((kind) => kind !== "prompt")
  if (nonPromptKinds.length > 1) return "mixed"
  if (kinds.has("template")) return "template-assisted"
  if (kinds.has("figma")) return "figma-grounded"
  if (kinds.has("image")) return "visual-reference"
  if (kinds.has("demo")) return "demo-replication"
  if (kinds.size > 1) return "mixed"
  return "prompt-only"
}

function defaultEvidenceRoles(kind: SourceEvidence["kind"]): SourceEvidence["evidenceRoles"] {
  switch (kind) {
    case "prompt":
      return ["intent", "copy", "interaction"]
    case "spec":
      return ["intent", "copy"]
    case "template":
      return ["layout"]
    case "demo":
      return ["interaction", "layout"]
    case "image":
      return ["visual", "layout", "copy"]
    case "figma":
      return ["visual", "layout", "copy"]
  }
}

function defaultLimitations(input: SourceEvidenceInput): string[] {
  if (input.limitations) return input.limitations
  if (input.kind === "spec") {
    return [
      "Specification evidence is written intent, not visual, layout, or interaction truth.",
    ]
  }
  if (input.kind === "image") {
    return ["Image evidence cannot define interaction behavior by itself."]
  }
  if (input.kind === "figma") {
    return ["Figma evidence may require interpretation before exact implementation."]
  }
  if (input.kind === "demo") {
    return ["Demo evidence is an interaction reference, not code truth."]
  }
  if (input.kind === "template") {
    return [
      "Template evidence is layout evidence, not implementation or code truth.",
      ...(!input.explicitSelection
        ? ["Template evidence cannot own layout authority without explicit user selection."]
        : []),
    ]
  }
  return []
}

function defaultConfidenceForKind(kind: SourceEvidence["kind"]) {
  switch (kind) {
    case "prompt":
      return 0.72
    case "spec":
      return 0.74
    case "template":
      return 0.76
    case "demo":
      return 0.68
    case "figma":
      return 0.72
    case "image":
      return 0.58
  }
}
