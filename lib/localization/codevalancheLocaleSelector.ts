import { hasCodevalancheLocaleBundle } from "./codevalancheLocaleBundleRegistry.ts"
import {
  CODEVALANCHE_DEFAULT_UI_LOCALE,
  CODEVALANCHE_UI_LOCALE_SYSTEM,
  CODEVALANCHE_UI_LOCALE_TAGS,
  getCodevalancheLocaleDefinition,
  resolveCodevalancheFormattingLocale,
  type CodevalancheLocaleDirection,
  type CodevalancheUiLocaleSelection,
  type CodevalancheUiLocaleTag,
} from "./codevalancheLocaleCatalog.ts"
import type { CodevalancheTranslator } from "./codevalancheLocaleMessages.ts"
import type { CodevalancheUiLocaleResolution } from "./codevalancheLocaleResolution.ts"
import {
  CODEVALANCHE_TIME_FORMATS,
  formatCodevalancheTime,
  type CodevalancheTimeFormat,
  type CodevalancheTimePresentation,
} from "./codevalancheTimeFormat.ts"

/**
 * The language selector, as data.
 *
 * ORDER IS PART OF THE CONTRACT. "System language" is always first, because it
 * is the only entry that is a policy rather than a language and a user
 * scanning for it should never have to hunt through the names. Everything
 * after it is sorted by the name AS DISPLAYED IN THE CURRENT INTERFACE
 * LANGUAGE, with that language's own collation — which means the order changes
 * when the interface language changes. Korean sits eleventh in English and
 * fourth in Romanian ("Coreeană"), and sorting the English names once and
 * reusing them would leave a Romanian user reading an alphabet that is not
 * theirs.
 */

export type CodevalancheUiLocaleOption = {
  readonly value: CodevalancheUiLocaleSelection
  readonly label: string
  /** The language's own name, when it is written differently from the label. */
  readonly ownName: string | null
  /** False for a language that is offered but still reads in English. */
  readonly translated: boolean
  readonly direction: CodevalancheLocaleDirection | null
}

export function listCodevalancheUiLocaleOptions(
  translator: CodevalancheTranslator,
): readonly CodevalancheUiLocaleOption[] {
  const languages = CODEVALANCHE_UI_LOCALE_TAGS.map((tag) => {
    const label = nameCodevalancheUiLocale(tag, translator)
    const { endonym, direction } = getCodevalancheLocaleDefinition(tag)
    return {
      value: tag as CodevalancheUiLocaleSelection,
      label,
      ownName: foldLanguageName(endonym) === foldLanguageName(label) ? null : endonym,
      translated: hasCodevalancheLocaleBundle(tag),
      direction,
    }
  })
  const collator = buildCollator(resolveCodevalancheFormattingLocale(translator.locale))
  languages.sort((left, right) => collator(left.label, right.label))
  return [
    {
      value: CODEVALANCHE_UI_LOCALE_SYSTEM,
      label: translator.t("settings.language.option.system"),
      ownName: null,
      translated: true,
      direction: null,
    },
    ...languages,
  ]
}

/** Letters that Unicode does not take apart, so removing accents misses them. */
const PLAIN_LETTERS: Readonly<Record<string, string>> = { ı: "i", ł: "l", đ: "d", ø: "o", ə: "e", ɓ: "b", ɗ: "d", ƙ: "k" }

/** A language name as people type it: small letters, no accents, no apostrophes. */
function foldLanguageName(name: string): string {
  return name.toLowerCase().normalize("NFD")
    .replace(/[\u0300-\u036f]/gu, "")
    .replace(/[ıłđøəɓɗƙ]/gu, (letter) => PLAIN_LETTERS[letter]!)
    .replace(/['‘’ʻʼ]/gu, "")
    .replace(/[\s()\-–,/]+/gu, " ")
    .trim()
}

/**
 * The rows of the open list for what the person typed.
 *
 * A language is found by its name in the interface language, by its own name
 * and by its English name: someone facing an interface they cannot read still
 * finds theirs. Names that START with the typed words come first ("Rom" is
 * Romanian before Oromo), because Enter takes the first row. With nothing
 * typed, the chosen language follows "System language" and the rest keep their
 * alphabetical order.
 */
export function searchCodevalancheUiLocaleOptions(
  options: readonly CodevalancheUiLocaleOption[],
  query: string,
  selected: CodevalancheUiLocaleSelection,
): readonly CodevalancheUiLocaleOption[] {
  const needle = foldLanguageName(query)
  if (!needle) {
    const rank = ({ value }: CodevalancheUiLocaleOption) => value === CODEVALANCHE_UI_LOCALE_SYSTEM ? 0 : value === selected ? 1 : 2
    return [...options].sort((left, right) => rank(left) - rank(right))
  }
  const ranked = options.map((option) => {
    const names = [option.label, option.ownName ?? "", option.value === CODEVALANCHE_UI_LOCALE_SYSTEM
      ? "" : getCodevalancheLocaleDefinition(option.value).englishName].map(foldLanguageName)
    return { option, rank: names.some((name) => name.startsWith(needle)) ? 0 : names.some((name) => name.includes(needle)) ? 1 : 2 }
  })
  return ranked.filter(({ rank }) => rank < 2).sort((left, right) => left.rank - right.rank).map(({ option }) => option)
}

/**
 * A language's name in the current interface language.
 *
 * An authored `language.name.<tag>` wins. A language added later needs none:
 * the platform's own CLDR data names it in every interface language, and its
 * English name from the catalog is the floor.
 */
function nameCodevalancheUiLocale(tag: CodevalancheUiLocaleTag, translator: CodevalancheTranslator): string {
  const key = `language.name.${tag}`
  if (translator.has(key)) return translator.t(key)
  const named = describeCodevalancheForeignLanguage(tag, translator.formattingLocale)
  if (named === tag) return getCodevalancheLocaleDefinition(tag).englishName
  return named.charAt(0).toLocaleUpperCase(translator.formattingLocale) + named.slice(1)
}

function buildCollator(formattingLocale: string): (left: string, right: string) => number {
  try {
    const collator = new Intl.Collator(formattingLocale, { sensitivity: "base", numeric: false })
    return (left, right) => collator.compare(left, right)
  } catch {
    return (left, right) => (left < right ? -1 : left > right ? 1 : 0)
  }
}

/**
 * Name a language Codevalanche does not offer, in the current interface
 * language.
 *
 * Injectable because the honest sentence depends on it: "System language:
 * Polish — using English" is only honest if "Polish" is right, and a test must
 * be able to pin that without depending on which ICU data a machine shipped.
 * When the platform cannot name the tag, the TAG is shown — an unfamiliar
 * `pl-PL` is still true, while a silent "English" would not be.
 */
export type CodevalancheLanguageNamer = (tag: string, inLocale: string) => string

const describeCodevalancheForeignLanguage: CodevalancheLanguageNamer = (tag, inLocale) => {
  try {
    const named = new Intl.DisplayNames([inLocale], { type: "language" }).of(tag)
    return named && named !== tag ? named : tag
  } catch {
    return tag
  }
}

/**
 * The one sentence under the selector, and it is never allowed to be vague.
 *
 * Every branch names the languages involved. The case that matters most is the
 * unsupported system language: the user is told WHICH language their OS asked
 * for and WHICH one they are actually reading, while "System language" stays
 * selected — because they did not choose English, and the control must not
 * pretend they did.
 */
export function describeCodevalancheUiLocaleResolution(
  resolution: CodevalancheUiLocaleResolution,
  translator: CodevalancheTranslator,
  nameForeignLanguage: CodevalancheLanguageNamer = describeCodevalancheForeignLanguage,
): string {
  const sentence = describeResolvedLanguage(resolution, translator, nameForeignLanguage)
  // Every language but English comes from machine translation (docs/LANGUAGES.md), and the reader is told so.
  if (resolution.resolvedLocale === CODEVALANCHE_DEFAULT_UI_LOCALE) return sentence
  return `${sentence} ${translator.t("settings.language.machineTranslated")}`
}

function describeResolvedLanguage(
  resolution: CodevalancheUiLocaleResolution,
  translator: CodevalancheTranslator,
  nameForeignLanguage: CodevalancheLanguageNamer,
): string {
  const formattingLocale = resolveCodevalancheFormattingLocale(translator.locale)
  const named = (tag: CodevalancheUiLocaleTag) => nameCodevalancheUiLocale(tag, translator)

  switch (resolution.source) {
    case "explicit_translated":
      return translator.t("settings.language.resolved.explicit", {
        language: named(resolution.requestedLocale),
      })
    case "explicit_fallback":
      return translator.t("settings.language.resolved.explicitFallback", {
        language: named(resolution.requestedLocale),
        fallback: named(resolution.resolvedLocale),
      })
    case "system_exact":
      return resolution.usesFallback
        ? translator.t("settings.language.resolved.systemRegional", {
          language: named(resolution.requestedLocale),
          resolved: named(resolution.resolvedLocale),
        })
        : translator.t("settings.language.resolved.systemExact", {
          language: named(resolution.requestedLocale),
        })
    case "system_regional":
      return translator.t("settings.language.resolved.systemRegional", {
        language: resolution.systemLocale
          ? nameForeignLanguage(resolution.systemLocale, formattingLocale)
          : named(resolution.requestedLocale),
        resolved: named(resolution.resolvedLocale),
      })
    case "system_unsupported":
      return translator.t("settings.language.resolved.systemUnsupported", {
        language: resolution.systemLocale
          ? nameForeignLanguage(resolution.systemLocale, formattingLocale)
          : named(resolution.resolvedLocale),
        resolved: named(resolution.resolvedLocale),
      })
  }
}

export type CodevalancheTimeFormatOption = {
  readonly value: CodevalancheTimeFormat
  readonly label: string
}

const TIME_FORMAT_KEYS: Readonly<Record<CodevalancheTimeFormat, string>> = Object.freeze({
  system: "settings.timeFormat.option.system",
  "12-hour": "settings.timeFormat.option.12h",
  "24-hour": "settings.timeFormat.option.24h",
})

export function listCodevalancheTimeFormatOptions(
  translator: CodevalancheTranslator,
): readonly CodevalancheTimeFormatOption[] {
  // Declaration order, not sorted: System is the default and 12 precedes 24.
  return CODEVALANCHE_TIME_FORMATS.map((value) => ({
    value,
    label: translator.t(TIME_FORMAT_KEYS[value]),
  }))
}

/**
 * A live example of the current choice.
 *
 * Rendered from the same formatter the rest of the product uses, on a fixed
 * instant, so the preview cannot drift from what the timeline will show.
 */
export function describeCodevalancheTimeFormatPreview(
  presentation: CodevalancheTimePresentation,
  translator: CodevalancheTranslator,
  sample: Date = new Date(),
): string {
  return translator.t("settings.timeFormat.preview", {
    example: formatCodevalancheTime(sample, presentation),
  })
}
