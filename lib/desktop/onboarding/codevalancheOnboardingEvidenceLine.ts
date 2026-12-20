/**
 * The measured line under a headline, in the one shape that can be translated.
 *
 * WHY THIS EXISTS. The walk's evidence lines started life as interpolated
 * strings — `${harness.label}: not installed`, `host ${can ? "can deliver" :
 * "cannot deliver"}` — and they were rendered under headlines that DID
 * translate. The monospace face they are set in is a claim that the line is a
 * quotation of machine state, and the version number, the account and the byte
 * count really are; but the words BETWEEN the quotations were Codevalanche's
 * own, and Codevalanche's words belong in the bundles. A Romanian user read a
 * Romanian headline with an English line beneath it, and no localization test
 * could see it: a template literal is not a raw JSX string.
 *
 * SO A LINE IS A LIST, NOT A SENTENCE. Each segment declares where its text
 * came from. A `quote` is text this product did not author — a tool's name,
 * the version it reported, an account reference, a formatted byte count, the
 * word a provider's route put in its own `status` field — and translating it
 * would be inventing a fact. A `phrase` is a word or two the product wrote to
 * connect the quotations, carried as a localization key precisely so that it
 * can be translated. The renderer joins them with the middle dot the walk
 * already used between measured parts.
 */

import type { CodevalancheStudioLocaleKey } from "../../localization/codevalancheStudioLocaleKeys.ts"

export type CodevalancheOnboardingEvidenceSegment =
  | { readonly kind: "quote"; readonly text: string }
  | {
      readonly kind: "phrase"
      readonly key: CodevalancheStudioLocaleKey
      readonly values?: Readonly<Record<string, string | number>>
    }

export type CodevalancheOnboardingEvidenceLine = readonly CodevalancheOnboardingEvidenceSegment[]

/** Text that came from outside. Empty and whitespace-only text is dropped. */
export function codevalancheEvidenceQuote(
  text: string | null | undefined,
): CodevalancheOnboardingEvidenceSegment | null {
  const trimmed = typeof text === "string" ? text.trim() : ""
  return trimmed.length > 0 ? { kind: "quote", text: trimmed } : null
}

/** Words Codevalanche wrote, named rather than spelled. */
export function codevalancheEvidencePhrase(
  key: CodevalancheStudioLocaleKey,
  values?: Readonly<Record<string, string | number>>,
): CodevalancheOnboardingEvidenceSegment {
  return values ? { kind: "phrase", key, values } : { kind: "phrase", key }
}

/** Drops the empty slots, and returns null rather than an empty line. */
export function codevalancheEvidenceLine(
  ...segments: readonly (CodevalancheOnboardingEvidenceSegment | null)[]
): CodevalancheOnboardingEvidenceLine | null {
  const kept = segments.filter((segment): segment is CodevalancheOnboardingEvidenceSegment => segment !== null)
  return kept.length > 0 ? kept : null
}

/**
 * The line as one string, for the DOM, the `title` attribute and the tests.
 * `translate` is the caller's translator, so the same line renders in whatever
 * language the window is in.
 */
export function formatCodevalancheOnboardingEvidenceLine(
  segments: CodevalancheOnboardingEvidenceLine | null | undefined,
  translate: (key: CodevalancheStudioLocaleKey, values?: Readonly<Record<string, string | number>>) => string,
): string | null {
  if (!segments || segments.length === 0) return null
  const parts = segments
    .map((segment) => (segment.kind === "quote" ? segment.text : translate(segment.key, segment.values)))
    .filter((part) => part.trim().length > 0)
  return parts.length > 0 ? parts.join(" · ") : null
}
