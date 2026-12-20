import type {
  SourceAuthority,
  SourceAuthorityRef,
  SourceEvidence,
  SourceKind,
} from "./ProjectIntake.ts"

function sourceAuthorityRef(
  source: SourceEvidence,
  input: {
    confidence: number
    reason: string
    limitations?: string[]
  },
): SourceAuthorityRef {
  return {
    target: "source",
    sourceId: source.id,
    sourceKind: source.kind,
    confidence: input.confidence,
    reason: input.reason,
    limitations: input.limitations || source.limitations,
  }
}

function inferredAuthority(reason: string, confidence = 0.35): SourceAuthorityRef {
  return {
    target: "inferred",
    confidence,
    reason,
    limitations: ["No explicit source owns this axis."],
  }
}

export function noAuthority(reason: string): SourceAuthorityRef {
  return {
    target: "none",
    confidence: 0,
    reason,
    limitations: ["No source evidence was provided for this axis."],
  }
}

export function buildDefaultSourceAuthority(sources: readonly SourceEvidence[]): SourceAuthority {
  const prompt = firstSourceOfKind(sources, "prompt")
  const selectedTemplate = sources.find((source) => source.kind === "template" && source.explicitSelection)
  const image = firstSourceOfKind(sources, "image")
  const figma = firstSourceOfKind(sources, "figma")
  const demo = firstSourceOfKind(sources, "demo")
  const visualSource = figma || image

  return {
    visualTruth: visualSource
      ? sourceAuthorityRef(visualSource, {
        confidence: visualSource.kind === "figma" ? 0.72 : 0.58,
        reason: `${visualSource.kind} source provides visual evidence.`,
      })
      : noAuthority("No visual source evidence was provided."),
    layoutTruth: selectedTemplate
      ? sourceAuthorityRef(selectedTemplate, {
        confidence: 0.76,
        reason: "An explicitly selected template may own layout intent.",
      })
      : figma
        ? sourceAuthorityRef(figma, {
          confidence: 0.62,
          reason: "Figma can provide layout evidence when no explicit template is selected.",
          limitations: [
            ...figma.limitations,
            "Layout evidence still requires implementation judgment before exact reproduction.",
          ],
        })
        : image
          ? sourceAuthorityRef(image, {
            confidence: 0.48,
            reason: "Image can provide coarse layout evidence when no explicit template or Figma source is selected.",
            limitations: [
              ...image.limitations,
              "Image layout evidence requires responsive interpretation.",
            ],
          })
        : inferredAuthority("Layout must be inferred from prompt and composition rules."),
    interactionTruth: demo
      ? sourceAuthorityRef(demo, {
        confidence: 0.68,
        reason: "Demo source can provide interaction reference evidence.",
        limitations: ["Demo is not code truth and must still be normalized."],
      })
      : prompt
        ? sourceAuthorityRef(prompt, {
          confidence: 0.52,
          reason: "Prompt source provides interaction intent when no demo is selected.",
        })
        : inferredAuthority("Interaction behavior must be inferred from available source evidence."),
    copyTruth: prompt
      ? sourceAuthorityRef(prompt, {
        confidence: 0.7,
        reason: "Prompt source owns user-stated copy intent.",
      })
      : figma
        ? sourceAuthorityRef(figma, {
          confidence: 0.5,
          reason: "Figma text can provide copy evidence when prompt copy is absent.",
          limitations: [
            ...figma.limitations,
            "Extracted Figma copy requires review before exact use.",
          ],
        })
        : inferredAuthority("Copy must be generated from normalized intent."),
  }
}

function firstSourceOfKind(
  sources: readonly SourceEvidence[],
  kind: SourceKind,
): SourceEvidence | null {
  return sources.find((source) => source.kind === kind) || null
}
