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
 */

export const CODEVALANCHE_UI_LOCALE_SYSTEM = "system" as const

export type CodevalancheUiLocaleSelection = typeof CODEVALANCHE_UI_LOCALE_SYSTEM | CodevalancheUiLocaleTag

export type CodevalancheLocaleDirection = "ltr" | "rtl"

/**
 * The writing system a locale renders in. Used only to pick a font stack that
 * is known to carry the script: a UI that resolves to Hindi with a Latin-only
 * stack shows tofu, and tofu is a rendering failure, not a translation gap.
 */
type CodevalancheLocaleScript =
  | "latin"
  | "arabic"
  | "devanagari"
  | "tamil"
  | "han-simplified"
  | "han-traditional"
  | "hangul"
  | "japanese"
  | "cyrillic"

export type CodevalancheLocaleDefinition = {
  /** BCP 47 tag. Also the stable resource-bundle id and the settings value. */
  readonly tag: CodevalancheUiLocaleTag
  /** English name, used as the final fallback for the selector label. */
  readonly englishName: string
  /** The language's own name, never translated. */
  readonly endonym: string
  readonly direction: CodevalancheLocaleDirection
  readonly script: CodevalancheLocaleScript
  /**
   * Locale used for `Intl` when the tag itself is not a formatting locale.
   * `zh-Hans`/`zh-Hant` are script tags; ICU wants a region to pick calendars
   * and hour cycles, so the verified regional anchor is named here rather than
   * guessed at the call site.
   */
  readonly formattingLocale: string
}

export const CODEVALANCHE_UI_LOCALE_TAGS = [
  "ar",
  "de",
  "en",
  "es",
  "fr",
  "hi",
  "id",
  "it",
  "ja",
  "ko",
  "pt-BR",
  "ro",
  "ru",
  "ta",
  "tr",
  "vi",
  "zh-Hans",
  "zh-Hant",
] as const

export type CodevalancheUiLocaleTag = (typeof CODEVALANCHE_UI_LOCALE_TAGS)[number]

export const CODEVALANCHE_DEFAULT_UI_LOCALE: CodevalancheUiLocaleTag = "en"

const DEFINITIONS: Readonly<Record<CodevalancheUiLocaleTag, CodevalancheLocaleDefinition>> = Object.freeze({
  ar: {
    tag: "ar",
    englishName: "Arabic (Modern Standard)",
    endonym: "العربية الفصحى",
    direction: "rtl",
    script: "arabic",
    formattingLocale: "ar",
  },
  de: {
    tag: "de",
    englishName: "German",
    endonym: "Deutsch",
    direction: "ltr",
    script: "latin",
    formattingLocale: "de",
  },
  en: {
    tag: "en",
    englishName: "English",
    endonym: "English",
    direction: "ltr",
    script: "latin",
    formattingLocale: "en",
  },
  es: {
    tag: "es",
    englishName: "Spanish",
    endonym: "Español",
    direction: "ltr",
    script: "latin",
    formattingLocale: "es",
  },
  fr: {
    tag: "fr",
    englishName: "French",
    endonym: "Français",
    direction: "ltr",
    script: "latin",
    formattingLocale: "fr",
  },
  hi: {
    tag: "hi",
    englishName: "Hindi",
    endonym: "हिन्दी",
    direction: "ltr",
    script: "devanagari",
    formattingLocale: "hi",
  },
  id: {
    tag: "id",
    englishName: "Indonesian",
    endonym: "Bahasa Indonesia",
    direction: "ltr",
    script: "latin",
    formattingLocale: "id",
  },
  it: {
    tag: "it",
    englishName: "Italian",
    endonym: "Italiano",
    direction: "ltr",
    script: "latin",
    formattingLocale: "it",
  },
  ja: {
    tag: "ja",
    englishName: "Japanese",
    endonym: "日本語",
    direction: "ltr",
    script: "japanese",
    formattingLocale: "ja",
  },
  ko: {
    tag: "ko",
    englishName: "Korean",
    endonym: "한국어",
    direction: "ltr",
    script: "hangul",
    formattingLocale: "ko",
  },
  "pt-BR": {
    tag: "pt-BR",
    englishName: "Portuguese (Brazil)",
    endonym: "Português (Brasil)",
    direction: "ltr",
    script: "latin",
    formattingLocale: "pt-BR",
  },
  ro: {
    tag: "ro",
    englishName: "Romanian",
    endonym: "Română",
    direction: "ltr",
    script: "latin",
    formattingLocale: "ro",
  },
  ru: {
    tag: "ru",
    englishName: "Russian",
    endonym: "Русский",
    direction: "ltr",
    script: "cyrillic",
    formattingLocale: "ru",
  },
  ta: {
    tag: "ta",
    englishName: "Tamil",
    endonym: "தமிழ்",
    direction: "ltr",
    script: "tamil",
    formattingLocale: "ta",
  },
  tr: {
    tag: "tr",
    englishName: "Turkish",
    endonym: "Türkçe",
    direction: "ltr",
    script: "latin",
    formattingLocale: "tr",
  },
  vi: {
    tag: "vi",
    englishName: "Vietnamese",
    endonym: "Tiếng Việt",
    direction: "ltr",
    script: "latin",
    formattingLocale: "vi",
  },
  "zh-Hans": {
    tag: "zh-Hans",
    englishName: "Chinese (Simplified)",
    endonym: "简体中文",
    direction: "ltr",
    script: "han-simplified",
    formattingLocale: "zh-Hans-CN",
  },
  "zh-Hant": {
    tag: "zh-Hant",
    englishName: "Chinese (Traditional)",
    endonym: "繁體中文",
    direction: "ltr",
    script: "han-traditional",
    formattingLocale: "zh-Hant-TW",
  },
})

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
 * Font stacks that are known to carry each script, ahead of the theme's own UI
 * font. The theme font is appended by the caller; this only guarantees that the
 * FIRST family able to draw the script is present, so a Devanagari or Arabic UI
 * never falls through to a Latin-only face and renders boxes.
 */
const CODEVALANCHE_LOCALE_FONT_STACKS: Readonly<Record<CodevalancheLocaleScript, string>> = Object.freeze({
  latin: '"Inter", "Segoe UI", system-ui, sans-serif',
  arabic: '"Segoe UI", "Noto Naskh Arabic", "Geeza Pro", "Tahoma", system-ui, sans-serif',
  devanagari: '"Nirmala UI", "Noto Sans Devanagari", "Kohinoor Devanagari", system-ui, sans-serif',
  tamil: '"Nirmala UI", "Noto Sans Tamil", "Tamil Sangam MN", "Latha", system-ui, sans-serif',
  "han-simplified": '"Microsoft YaHei", "PingFang SC", "Noto Sans SC", "Source Han Sans SC", system-ui, sans-serif',
  "han-traditional": '"Microsoft JhengHei", "PingFang TC", "Noto Sans TC", "Source Han Sans TC", system-ui, sans-serif',
  hangul: '"Malgun Gothic", "Apple SD Gothic Neo", "Noto Sans KR", system-ui, sans-serif',
  japanese: '"Yu Gothic UI", "Hiragino Sans", "Noto Sans JP", "Meiryo", system-ui, sans-serif',
  cyrillic: '"Inter", "Segoe UI", system-ui, sans-serif',
})

export function resolveCodevalancheLocaleFontStack(tag: CodevalancheUiLocaleTag): string {
  return CODEVALANCHE_LOCALE_FONT_STACKS[DEFINITIONS[tag].script]
}
