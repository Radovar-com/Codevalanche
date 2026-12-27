/**
 * The projection Studio renders to show what a project was started from.
 *
 * It is derived from the canonical ProjectIntake, never from the raw manifest
 * fields, so the surface can only ever name evidence the source contract holds
 * and the authority it actually owns. Pure, so both the server component that
 * builds it and the client card that renders it can use it.
 */

import { truncateCodevalancheText } from "../../../../lib/codevalanche/text/codevalancheTextBoundary.ts"
import type { ProjectIntake, SourceAuthorityAxis, SourceKind } from "@/lib/codevalanche/intake/index.ts"

const CODEVALANCHE_STUDIO_START_PROVENANCE_INTENT_MAX_CHARS = 600

type CodevalancheStudioStartProvenanceSource = {
  id: string
  kind: SourceKind
  label: string
  roles: string[]
}

type CodevalancheStudioStartProvenanceAuthority = {
  axis: SourceAuthorityAxis
  sourceLabel: string | null
}

export type CodevalancheStudioStartProvenance = {
  intent: string
  intakeMode: string
  sources: CodevalancheStudioStartProvenanceSource[]
  authority: CodevalancheStudioStartProvenanceAuthority[]
}

const SOURCE_KIND_LABELS: Record<SourceKind, string> = {
  prompt: "Prompt",
  spec: "Specification",
  image: "Screenshot",
  template: "Template",
  figma: "Figma",
  demo: "Demo",
}

export function buildCodevalancheStudioStartProvenance(input: {
  intake: ProjectIntake
  intent: string
}): CodevalancheStudioStartProvenance | null {
  const intent = input.intent.trim()
  if (!intent) {
    return null
  }

  const sources = input.intake.sources.map((source) => ({
    id: source.id,
    kind: source.kind,
    label: source.label?.trim() || SOURCE_KIND_LABELS[source.kind],
    roles: [...source.evidenceRoles],
  }))
  const labelBySourceId = new Map(sources.map((source) => [source.id, source.label]))

  const authority: CodevalancheStudioStartProvenanceAuthority[] = [
    { axis: "visual", ref: input.intake.sourceAuthority.visualTruth },
    { axis: "layout", ref: input.intake.sourceAuthority.layoutTruth },
    { axis: "interaction", ref: input.intake.sourceAuthority.interactionTruth },
    { axis: "copy", ref: input.intake.sourceAuthority.copyTruth },
  ].map((entry) => ({
    axis: entry.axis as SourceAuthorityAxis,
    // Only a source-owned axis names a source. Inferred and unowned axes say so
    // rather than borrowing a label they do not have.
    sourceLabel: entry.ref.target === "source" && entry.ref.sourceId
      ? labelBySourceId.get(entry.ref.sourceId) ?? null
      : null,
  }))

  return {
    intent: intent.length > CODEVALANCHE_STUDIO_START_PROVENANCE_INTENT_MAX_CHARS
      ? `${truncateCodevalancheText(intent, CODEVALANCHE_STUDIO_START_PROVENANCE_INTENT_MAX_CHARS).trimEnd()}…`
      : intent,
    intakeMode: input.intake.intakeMode,
    sources,
    authority,
  }
}

/**
 * A workspace carries start provenance once it has a recorded intent. Evidence
 * beyond the prompt is optional: a prompt-only start is still a real start.
 */
export function hasCodevalancheStudioStartProvenance(workspace: {
  brief: string | null
}) {
  return Boolean(workspace.brief?.trim())
}
