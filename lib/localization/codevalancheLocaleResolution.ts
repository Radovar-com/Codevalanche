import {
  CODEVALANCHE_DEFAULT_UI_LOCALE,
  CODEVALANCHE_UI_LOCALE_SYSTEM,
  getCodevalancheLocaleDefinition,
  isCodevalancheUiLocaleSelection,
  isCodevalancheUiLocaleTag,
  type CodevalancheLocaleDirection,
  type CodevalancheUiLocaleSelection,
  type CodevalancheUiLocaleTag,
} from "./codevalancheLocaleCatalog.ts"
import { hasCodevalancheLocaleBundle } from "./codevalancheLocaleBundleRegistry.ts"

/**
 * How a UI-language SETTING becomes the language actually on screen.
 *
 * Two independent questions, answered in order, and the UI has to be able to
 * report both:
 *
 *   1. WHICH LANGUAGE DID THE USER ASK FOR? An explicit pick answers this
 *      outright and always wins over the operating system — a user who chose
 *      Romanian on a German laptop keeps Romanian, and a later OS change must
 *      not quietly take it away. Only "System language" asks the OS, and only
 *      then do the regional/family mappings run.
 *
 *   2. IS THAT LANGUAGE TRANSLATED YET? Independently. A language may be
 *      offered and still have no bundle, in which case the answer is English —
 *      and the resolution says so explicitly (`explicit_fallback`) so the
 *      screen can name both languages instead of silently showing English and
 *      leaving the user to conclude the setting did nothing.
 *
 * ENGLISH IS THE FLOOR, NEVER THE FIRST GUESS. Every branch below tries the
 * verified mappings before it reaches for `en`.
 */

type CodevalancheUiLocaleResolutionSource =
  /** The user picked this language and it has a bundle. */
  | "explicit_translated"
  /** The user picked this language; it is offered but not translated yet. */
  | "explicit_fallback"
  /** System language is offered as-is. */
  | "system_exact"
  /** System language mapped to an offered regional or family variant. */
  | "system_regional"
  /** System language is not offered at all. */
  | "system_unsupported"

export type CodevalancheUiLocaleResolution = {
  /** Exactly what is persisted in settings. */
  readonly selection: CodevalancheUiLocaleSelection
  /** The OS locale that was consulted, or null when the pick was explicit. */
  readonly systemLocale: string | null
  /**
   * The catalog locale the request maps to, BEFORE translation coverage.
   * Under System with an unsupported OS language this is `en`, and
   * `systemLocale` still carries the honest original.
   */
  readonly requestedLocale: CodevalancheUiLocaleTag
  /** The locale whose strings and number/date formats are on screen. */
  readonly resolvedLocale: CodevalancheUiLocaleTag
  readonly source: CodevalancheUiLocaleResolutionSource
  readonly direction: CodevalancheLocaleDirection
  /** True when `requestedLocale` had to fall back to reach `resolvedLocale`. */
  readonly usesFallback: boolean
}

export type CodevalancheSystemLocaleMatch = {
  readonly tag: CodevalancheUiLocaleTag
  readonly kind: "exact" | "regional"
}

/**
 * Verified language-family mappings.
 *
 * Only entries whose meaning is unambiguous are listed. `pt` and `pt-PT` map to
 * `pt-BR` because Codevalanche ships one Portuguese and it is closer to any
 * Portuguese than English is — the UI still names both, so a European
 * Portuguese speaker is told which variety they are reading.
 */
const LANGUAGE_FAMILY: Readonly<Record<string, CodevalancheUiLocaleTag>> = Object.freeze({
  ar: "ar",
  de: "de",
  en: "en",
  es: "es",
  fr: "fr",
  hi: "hi",
  id: "id",
  // Java's retired code for Indonesian, still emitted by some runtimes.
  in: "id",
  it: "it",
  ja: "ja",
  ko: "ko",
  pt: "pt-BR",
  ro: "ro",
  // Moldovan is Romanian; the `mo` code was withdrawn but still appears.
  mo: "ro",
  ru: "ru",
  ta: "ta",
  tr: "tr",
  vi: "vi",
})

/**
 * Chinese is decided by SCRIPT, and the region is only evidence about it.
 * Regions not listed fall through to Simplified, which is what CLDR's
 * likely-subtags does for a bare `zh`.
 */
const TRADITIONAL_CHINESE_REGIONS = new Set(["TW", "HK", "MO"])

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

  if (parsed.language === "zh") {
    if (parsed.script === "Hans") return { tag: "zh-Hans", kind: "exact" }
    if (parsed.script === "Hant") return { tag: "zh-Hant", kind: "exact" }
    const tag: CodevalancheUiLocaleTag = parsed.region && TRADITIONAL_CHINESE_REGIONS.has(parsed.region)
      ? "zh-Hant"
      : "zh-Hans"
    return { tag, kind: "regional" }
  }

  if (parsed.language === "pt") {
    return parsed.region === "BR"
      ? { tag: "pt-BR", kind: "exact" }
      : { tag: "pt-BR", kind: "regional" }
  }

  const tag = LANGUAGE_FAMILY[parsed.language]
  if (!tag) return null
  // A bare `de` is the offered language itself; `de-AT` is a region resolving
  // onto it, and the UI is entitled to say which of the two happened.
  return { tag, kind: parsed.hadSubtags || parsed.language !== tag ? "regional" : "exact" }
}

function matchCodevalancheSystemLocales(
  locales: readonly string[],
): { readonly match: CodevalancheSystemLocaleMatch; readonly locale: string } | null {
  // Per candidate, in the order the OS ranked them. An exact-first sweep across
  // the whole list would let a lower-ranked exact match ("ro") beat the user's
  // first preference ("en-GB"), which inverts the preference the OS expressed.
  for (const locale of locales) {
    const match = matchCodevalancheSystemLocale(locale)
    if (match) return { match, locale }
  }
  return null
}

export function normalizeCodevalancheUiLocaleSelection(value: unknown): CodevalancheUiLocaleSelection {
  return isCodevalancheUiLocaleSelection(value) ? value : CODEVALANCHE_UI_LOCALE_SYSTEM
}

export function resolveCodevalancheUiLocale(input: {
  readonly selection: unknown
  /** OS languages, most preferred first. */
  readonly systemLocales?: readonly string[]
}): CodevalancheUiLocaleResolution {
  const selection = normalizeCodevalancheUiLocaleSelection(input.selection)
  const systemLocales = (input.systemLocales ?? []).filter(
    (candidate): candidate is string => typeof candidate === "string" && candidate.trim().length > 0,
  )

  if (isCodevalancheUiLocaleTag(selection)) {
    const translated = hasCodevalancheLocaleBundle(selection)
    const resolvedLocale = translated ? selection : CODEVALANCHE_DEFAULT_UI_LOCALE
    return {
      selection,
      systemLocale: null,
      requestedLocale: selection,
      resolvedLocale,
      source: translated ? "explicit_translated" : "explicit_fallback",
      direction: getCodevalancheLocaleDefinition(resolvedLocale).direction,
      usesFallback: !translated,
    }
  }

  const matched = matchCodevalancheSystemLocales(systemLocales)
  const systemLocale = systemLocales[0] ?? null

  if (!matched) {
    return {
      selection,
      systemLocale,
      requestedLocale: CODEVALANCHE_DEFAULT_UI_LOCALE,
      resolvedLocale: CODEVALANCHE_DEFAULT_UI_LOCALE,
      source: "system_unsupported",
      direction: getCodevalancheLocaleDefinition(CODEVALANCHE_DEFAULT_UI_LOCALE).direction,
      usesFallback: true,
    }
  }

  const requestedLocale = matched.match.tag
  const translated = hasCodevalancheLocaleBundle(requestedLocale)
  const resolvedLocale = translated ? requestedLocale : CODEVALANCHE_DEFAULT_UI_LOCALE
  return {
    selection,
    systemLocale: matched.locale,
    requestedLocale,
    resolvedLocale,
    // The mapping stays visible even when the bundle is missing: "German, using
    // English" and "Austrian German, using English" are different sentences.
    source: matched.match.kind === "exact" ? "system_exact" : "system_regional",
    direction: getCodevalancheLocaleDefinition(resolvedLocale).direction,
    usesFallback: !translated,
  }
}

/**
 * The OS languages this process can see, most preferred first.
 *
 * Not a guess: when the host exposes nothing, the list is EMPTY and the
 * resolution reports `system_unsupported` rather than pretending the machine
 * asked for English.
 */
export function readCodevalancheSystemLocales(navigatorLike?: {
  readonly languages?: readonly string[]
  readonly language?: string
}): readonly string[] {
  const source = navigatorLike ?? (typeof navigator === "undefined" ? undefined : navigator)
  if (!source) return []
  if (Array.isArray(source.languages) && source.languages.length > 0) return [...source.languages]
  return typeof source.language === "string" && source.language.trim() ? [source.language] : []
}
