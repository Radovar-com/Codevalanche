/**
 * The exact set of UI languages Codevalanche offers, and what each one needs to
 * render correctly.
 *
 * UI LANGUAGE IS NOT CONVERSATION LANGUAGE. Nothing in this module — or in
 * anything that imports it — may reach the prompt path. The model answers in
 * whatever language the user writes in, and changing the chrome must never
 * rewrite a single byte the runtime receives.
 *
 * WHY THE TAGS LOOK LIKE THIS. Chinese is carried as two script subtags rather
 * than as regions, because Simplified and Traditional are different writing
 * systems and `zh-CN`/`zh-TW` would make the distinction look like a border.
 * Arabic is Modern Standard (`ar`) with no region, which is the register a
 * product UI is actually written in. Portuguese is `pt-BR` because that is the
 * variety Codevalanche ships; a `pt-PT` system stays honest about it (see
 * `codevalancheLocaleResolution.ts`).
 *
 * THE LIST IS NOT WRITTEN HERE. It lives in `texts/languages.json`, beside the
 * translations; `node scripts/texts/texts.mjs add-language <tag>` extends it.
 */
import {
  GENERATED_FONT_STACKS,
  GENERATED_LANGUAGES,
  GENERATED_LANGUAGE_TAGS,
} from "./generated/languages.ts"

export const CODEVALANCHE_UI_LOCALE_SYSTEM = "system" as const

export type CodevalancheUiLocaleSelection = typeof CODEVALANCHE_UI_LOCALE_SYSTEM | CodevalancheUiLocaleTag

export type CodevalancheLocaleDirection = "ltr" | "rtl"

export type CodevalancheLocaleDefinition = {
  /** BCP 47 tag. Also the stable resource-bundle id and the settings value. */
  readonly tag: CodevalancheUiLocaleTag
  /** English name, used as the final fallback for the selector label. */
  readonly englishName: string
  /** The language's own name, never translated. */
  readonly endonym: string
  readonly direction: CodevalancheLocaleDirection
  /**
   * The writing system. Picks a font stack known to carry it: a UI that
   * resolves to Hindi with a Latin-only stack shows tofu, and tofu is a
   * rendering failure, not a translation gap.
   */
  readonly script: string
  /**
   * Locale used for `Intl` when the tag itself is not a formatting locale.
   * `zh-Hans`/`zh-Hant` are script tags; ICU wants a region to pick calendars
   * and hour cycles, so the verified regional anchor is named here rather than
   * guessed at the call site.
   */
  readonly formattingLocale: string
  /**
   * System-language prefixes this language answers to, longest match wins.
   * `pt-BR` lists `pt`, so a European Portuguese system reads Portuguese
   * rather than English for as long as `pt-PT` is not in the list itself.
   */
  readonly match: readonly string[]
}

/** Every language in `texts/languages.json`, in tag order. */
export const CODEVALANCHE_UI_LOCALE_TAGS = GENERATED_LANGUAGE_TAGS

export type CodevalancheUiLocaleTag = (typeof GENERATED_LANGUAGE_TAGS)[number]

export const CODEVALANCHE_DEFAULT_UI_LOCALE: CodevalancheUiLocaleTag = "en"

const DEFINITIONS: Readonly<Record<CodevalancheUiLocaleTag, CodevalancheLocaleDefinition>> = GENERATED_LANGUAGES

export function isCodevalancheUiLocaleTag(value: unknown): value is CodevalancheUiLocaleTag {
  return typeof value === "string" && (CODEVALANCHE_UI_LOCALE_TAGS as readonly string[]).includes(value)
}

export function isCodevalancheUiLocaleSelection(value: unknown): value is CodevalancheUiLocaleSelection {
  return value === CODEVALANCHE_UI_LOCALE_SYSTEM || isCodevalancheUiLocaleTag(value)
}

export function getCodevalancheLocaleDefinition(tag: CodevalancheUiLocaleTag): CodevalancheLocaleDefinition {
  return DEFINITIONS[tag]
}

export function listCodevalancheLocaleDefinitions(): readonly CodevalancheLocaleDefinition[] {
  return CODEVALANCHE_UI_LOCALE_TAGS.map((tag) => DEFINITIONS[tag])
}

/**
 * The `Intl` locale for a UI locale.
 *
 * Separate from the resource tag on purpose: `zh-Hans` names a bundle, not a
 * calendar. Formatting with the bare script tag makes ICU fall back to a
 * default region whose date order and hour cycle nobody chose.
 */
export function resolveCodevalancheFormattingLocale(tag: CodevalancheUiLocaleTag): string {
  return DEFINITIONS[tag].formattingLocale
}

/**
 * A font stack known to carry the language's script, ahead of the theme's own
 * UI font. The theme font is appended by the caller; this only guarantees that
 * the FIRST family able to draw the script is present, so a Devanagari or
 * Arabic UI never falls through to a Latin-only face and renders boxes.
 */
export function resolveCodevalancheLocaleFontStack(tag: CodevalancheUiLocaleTag): string {
  return GENERATED_FONT_STACKS[DEFINITIONS[tag].script as keyof typeof GENERATED_FONT_STACKS]
}
