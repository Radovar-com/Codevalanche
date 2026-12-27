import { listCodevalancheLocaleDefinitions, type CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"

export type CodevalancheSystemLocaleMatch = {
  readonly tag: CodevalancheUiLocaleTag
  readonly kind: "exact" | "regional"
}

/**
 * System-language prefixes, longest first, from `match` in
 * `texts/languages.json`. A language with no `match` answers to its own tag.
 *
 * Chinese is decided by SCRIPT, and the region is only evidence about it: the
 * file sends Taiwan, Hong Kong and Macao to Traditional and everything else to
 * Simplified, which is what CLDR's likely-subtags does for a bare `zh`.
 */
const PREFIXES: readonly { readonly prefix: string; readonly tag: CodevalancheUiLocaleTag }[] =
  listCodevalancheLocaleDefinitions()
    .flatMap(({ tag, match }) => match.map((prefix) => ({ prefix: prefix.toLowerCase(), tag })))
    .sort((left, right) => right.prefix.length - left.prefix.length)

type ParsedLocale = {
  readonly language: string
  readonly script: string | null
  readonly region: string | null
  readonly hadSubtags: boolean
}

function parseLocale(value: string): ParsedLocale | null {
  const cleaned = value.trim().replace(/_/g, "-")
  try {
    // OS tags may include valid Unicode extensions or private-use subtags.
    // Let the platform parse BCP 47 rather than treating every subtag as a
    // language/script/region fragment (or rejecting singleton u/x outright).
    const locale = new Intl.Locale(cleaned)
    return {
      // Retired primary codes still count as a family mapping in the UI.
      language: cleaned.split("-")[0]!.toLowerCase(),
      script: locale.script || null,
      region: locale.region || null,
      hadSubtags: cleaned.includes("-"),
    }
  } catch {
    return null
  }
}

/**
 * Map one OS locale onto an offered language, or refuse.
 *
 * Refusing is a first-class answer here: the caller needs "Polish is not
 * offered" to be distinguishable from "Polish resolved to English", because
 * only the first one has an honest sentence to show.
 */
export function matchCodevalancheSystemLocale(value: string): CodevalancheSystemLocaleMatch | null {
  const parsed = parseLocale(value)
  if (!parsed) return null

  // Script before region: `zh-Hant-CN` is Traditional wherever it is read.
  const requested = [
    parsed.script ? `${parsed.language}-${parsed.script.toLowerCase()}` : null,
    parsed.region ? `${parsed.language}-${parsed.region.toLowerCase()}` : null,
    parsed.language,
  ].filter((candidate): candidate is string => candidate !== null)
  const found = PREFIXES.find(({ prefix }) => requested.includes(prefix))
  if (!found) return null
  // A bare `de` is the offered language itself; `de-AT` is a region resolving
  // onto it, and the UI is entitled to say which of the two happened. A tag that
  // names a region or script itself (`pt-BR`) is exact when the system names it.
  const own = found.tag.toLowerCase()
  const exact = own.includes("-") ? requested.includes(own) : !parsed.hadSubtags && parsed.language === own
  return { tag: found.tag, kind: exact ? "exact" : "regional" }
}
