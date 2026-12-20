// The catalog's self-description gate: an entry's hand-authored `quant`,
// `approximateSizeLabel` and `hardwareLabel` read back as data and checked
// against the artifact the entry names. Split out of
// codevalancheDesktopLocalAiCatalog.ts (which re-exports every name here) so the
// catalog file holds the catalog; behaviour is unchanged.
import type { CodevalancheDesktopLocalAiCatalogModel } from "../codevalancheDesktopLocalAiCatalog.ts"

export type CodevalancheDesktopLocalAiCatalogSelfDescriptionViolation =
  | "quant_not_in_artifact_file_name"
  | "size_label_unreadable"
  | "size_label_disagrees_with_size_bytes"

/**
 * Largest relative gap allowed between `approximateSizeLabel` and `sizeBytes`.
 *
 * Chosen, not derived — so here is the basis: across the real catalog the worst
 * gap today is 0.49% (gemma4:12b, "About 7.7GB" vs 7_662_533_088 B), and the
 * pin below re-measures that every run, so this bound carries roughly four
 * times the headroom the real data needs. It is deliberately far too coarse to
 * validate a size; its only job is to be tight enough that an entry repointed
 * at a DIFFERENT artifact stops agreeing with the label a human wrote for the
 * artifact the entry used to name. Widening it to make a failing entry pass
 * would be the exact move this lane exists to prevent — fix the entry instead.
 */
const CODEVALANCHE_DESKTOP_LOCAL_AI_SIZE_LABEL_TOLERANCE = 0.02

/**
 * `approximateSizeLabel` is authored and gated in SI/decimal units (MB = 1e6),
 * and that is a DELIBERATE convention choice, not an accident of the regex:
 * the label is transcribed by a human from upstream Hugging Face listings,
 * which publish decimal sizes, so authoring in the source's own convention is
 * what keeps the transcription honest and this gate's tolerance meaningful.
 *
 * Users do not see this convention. Every user-facing surface renders byte
 * counts through formatCodevalancheDesktopLocalAiJobBytes (binary units, the
 * convention the rest of their Windows machine uses), and the model row
 * resolves its size chip from recorded byte counts via
 * resolveCodevalancheDesktopLocalAiRowSizeLabel — the hand-written label only
 * reaches the screen for entries that record no byte count at all. The label's
 * real job is to be independently-authored redundancy for the self-description
 * check above, in the units its author actually read upstream.
 */
const CODEVALANCHE_DESKTOP_LOCAL_AI_SIZE_LABEL_UNITS: Readonly<Record<string, number>> = {
  MB: 1_000_000,
  GB: 1_000_000_000,
}

/**
 * Cross-checks a catalog entry against ITSELF, and exists because the captured
 * upstream register cannot do this job.
 *
 * The register in codevalancheDesktopLocalAiCatalogUpstreamPointers.ts is captured
 * BY FETCHING `gguf.repo`/`gguf.file` — the very fields an entry uses to say
 * which artifact it means. So it certifies that `sha256` and `sizeBytes`
 * describe the artifact the entry points at, and it is structurally incapable
 * of noticing an entry repointed at a different artifact: re-running the
 * capture script simply re-certifies the new target. That circularity is real
 * and is not fixed here.
 *
 * What IS fixed here is that repointing no longer leaves the entry internally
 * consistent. `quant` and `approximateSizeLabel` are authored by hand for the
 * artifact the entry names, are never inputs to the capture script, and are not
 * rewritten by it — so moving `file` to another quantisation makes the entry
 * contradict itself in two independent places, whatever the register says.
 *
 * Fail-closed: a label this cannot read is a violation, not a skipped check.
 */
export function findCodevalancheDesktopLocalAiCatalogSelfDescriptionViolations(
  model: Pick<CodevalancheDesktopLocalAiCatalogModel, "gguf" | "approximateSizeLabel">,
): readonly CodevalancheDesktopLocalAiCatalogSelfDescriptionViolation[] {
  if (!model.gguf) return []
  const gguf = model.gguf as Record<string, unknown>
  const violations: CodevalancheDesktopLocalAiCatalogSelfDescriptionViolation[] = []
  const quant = typeof gguf.quant === "string" ? gguf.quant : ""
  const file = typeof gguf.file === "string" ? gguf.file : ""
  // Case-insensitive because publishers disagree on case for the same
  // quantisation (`...-q4_k_m.gguf` and `...-Q4_K_M.gguf` are both real).
  if (quant.length === 0 || !file.toLowerCase().includes(quant.toLowerCase())) {
    violations.push("quant_not_in_artifact_file_name")
  }
  const sizeBytes = gguf.sizeBytes
  const parsedLabel = parseCodevalancheDesktopLocalAiApproximateSizeLabel(model.approximateSizeLabel)
  if (parsedLabel === null || typeof sizeBytes !== "number" || !Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    violations.push("size_label_unreadable")
  } else if (
    measureCodevalancheDesktopLocalAiSizeLabelGap(parsedLabel, sizeBytes) > CODEVALANCHE_DESKTOP_LOCAL_AI_SIZE_LABEL_TOLERANCE
  ) {
    violations.push("size_label_disagrees_with_size_bytes")
  }
  return violations
}

/** Bytes a label such as `About 7.7GB` claims, or null if it cannot be read. */
export function parseCodevalancheDesktopLocalAiApproximateSizeLabel(label: unknown): number | null {
  if (typeof label !== "string") return null
  const match = /(\d+(?:\.\d+)?)\s*(MB|GB)\b/i.exec(label)
  if (!match) return null
  const unit = CODEVALANCHE_DESKTOP_LOCAL_AI_SIZE_LABEL_UNITS[match[2]!.toUpperCase()]
  const value = Number(match[1])
  if (unit === undefined || !Number.isFinite(value) || value <= 0) return null
  return value * unit
}

/** Relative gap between a label's claimed byte count and the recorded one. */
export function measureCodevalancheDesktopLocalAiSizeLabelGap(labelBytes: number, sizeBytes: number): number {
  return Math.abs(labelBytes - sizeBytes) / sizeBytes
}

/**
 * The RAM a catalog entry's `hardwareLabel` names, as data (R3 F5, lot C · C2).
 *
 * The first-run walk offers the starter model before anyone opens Settings, and
 * a person has to see what it needs BEFORE choosing it: "64 GB RAM recommended"
 * is the fact that tells a 16 GB laptop owner to pick something else. The label
 * is authored in one fixed grammar ("<n>GB RAM recommended" / "<n>GB RAM
 * minimum"), the same way `approximateSizeLabel` is, and read the same way. RAM
 * is sold and reported in binary units, so "64GB" is 64 GiB — which is also what
 * the walk's byte formatter prints back as "64 GB".
 *
 * Fail-closed: any other wording is `null`, and the walk then says nothing about
 * RAM rather than something it cannot stand behind. A catalog pin checks that
 * every shipped entry parses.
 */
export type CodevalancheDesktopLocalAiMemoryGuidance = {
  readonly bytes: number
  readonly kind: "recommended" | "minimum"
}

export function parseCodevalancheDesktopLocalAiMemoryGuidance(label: unknown): CodevalancheDesktopLocalAiMemoryGuidance | null {
  if (typeof label !== "string") return null
  const match = /^\s*(\d+(?:\.\d+)?)\s*GB\s+RAM\s+(recommended|minimum)\s*$/i.exec(label)
  if (!match) return null
  const gibibytes = Number(match[1])
  if (!Number.isFinite(gibibytes) || gibibytes <= 0) return null
  return {
    bytes: Math.round(gibibytes * 1024 * 1024 * 1024),
    kind: match[2]!.toLowerCase() === "minimum" ? "minimum" : "recommended",
  }
}
