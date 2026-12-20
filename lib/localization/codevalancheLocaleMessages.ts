import {
  isCodevalanchePluralMessage,
  type CodevalancheLocaleMessage,
} from "./codevalancheLocaleBundleContract.ts"
import { getCodevalancheLocaleBundle } from "./codevalancheLocaleBundleRegistry.ts"
import {
  CODEVALANCHE_DEFAULT_UI_LOCALE,
  resolveCodevalancheFormattingLocale,
  type CodevalancheUiLocaleTag,
} from "./codevalancheLocaleCatalog.ts"
import { pseudolocalizeCodevalancheMessage } from "./codevalanchePseudolocale.ts"

/**
 * Looking a string up, and the two things that must never happen while doing it.
 *
 * NO RUNTIME TRANSLATION. A key that has no string in the requested language
 * falls back to English. It is never sent anywhere to be translated, and never
 * synthesised. There is exactly one place a string can come from: a bundle file
 * in this build.
 *
 * A MISSING KEY MUST LOOK MISSING. When neither the locale nor English has the
 * key, the key itself is returned. Returning "" would hide a missing string
 * behind an empty label that looks like a layout bug, and inventing a
 * human-readable sentence from the key would hide it behind something that
 * looks translated. `listCodevalancheMissingLocaleKeys` turns the same fact
 * into a test.
 */

export type CodevalancheMessageValues = Readonly<Record<string, string | number>>

export type CodevalancheTranslator = {
  readonly locale: CodevalancheUiLocaleTag
  /** The `Intl` locale for numbers, dates and collation. */
  readonly formattingLocale: string
  readonly pseudo: boolean
  t(key: string, values?: CodevalancheMessageValues): string
  /** True when the key resolved from a bundle rather than falling through. */
  has(key: string): boolean
}

export type CodevalancheTranslatorOptions = {
  /**
   * Render every string through the pseudolocale.
   *
   * A development aid, never a shipped language: it expands the text and marks
   * both ends so clipped layouts and strings that skipped the bundle are
   * visible at a glance.
   */
  readonly pseudo?: boolean
}

const PLACEHOLDER = /\{([a-zA-Z][a-zA-Z0-9_]*)\}/g

function readMessage(locale: CodevalancheUiLocaleTag, key: string): CodevalancheLocaleMessage | null {
  const bundle = getCodevalancheLocaleBundle(locale)
  const message = bundle && Object.hasOwn(bundle.messages, key) ? bundle.messages[key] : undefined
  return message === undefined ? null : message
}

/**
 * The lookup order for one key: requested language, then English.
 *
 * Deliberately only two steps. A deeper chain (pt-BR -> pt -> en) would need a
 * `pt` bundle nobody ships, and the intermediate hop is exactly where a string
 * can silently come from a variety the user never selected.
 */
function resolveMessage(
  locale: CodevalancheUiLocaleTag,
  key: string,
): { readonly message: CodevalancheLocaleMessage; readonly from: CodevalancheUiLocaleTag } | null {
  const direct = readMessage(locale, key)
  if (direct !== null) return { message: direct, from: locale }
  if (locale === CODEVALANCHE_DEFAULT_UI_LOCALE) return null
  const english = readMessage(CODEVALANCHE_DEFAULT_UI_LOCALE, key)
  return english === null ? null : { message: english, from: CODEVALANCHE_DEFAULT_UI_LOCALE }
}

function selectPluralForm(
  message: CodevalancheLocaleMessage,
  locale: CodevalancheUiLocaleTag,
  rules: Map<CodevalancheUiLocaleTag, Intl.PluralRules>,
  count: number | undefined,
): string {
  if (!isCodevalanchePluralMessage(message)) return message
  if (count === undefined) return message.other
  let category: Intl.LDMLPluralRule = "other"
  try {
    let rule = rules.get(locale)
    if (!rule) {
      rule = new Intl.PluralRules(resolveCodevalancheFormattingLocale(locale))
      rules.set(locale, rule)
    }
    category = rule.select(count)
  } catch {
    // A locale ICU cannot build rules for still has to render something, and
    // `other` is the one category CLDR guarantees every language defines.
    category = "other"
  }
  return message[category] ?? message.other
}

function interpolate(
  template: string,
  values: CodevalancheMessageValues | undefined,
  formatNumber: (value: number) => string,
): string {
  if (!values) return template
  return template.replace(PLACEHOLDER, (match, name: string) => {
    const value = values[name]
    if (value === undefined) return match
    return typeof value === "number" ? formatNumber(value) : value
  })
}

function createNumberFormatter(formattingLocale: string) {
  let formatter: Intl.NumberFormat | undefined
  return (value: number): string => {
    try {
      formatter ??= new Intl.NumberFormat(formattingLocale)
      return formatter.format(value)
    } catch {
      return String(value)
    }
  }
}

export function formatCodevalancheNumber(value: number, formattingLocale: string): string {
  return createNumberFormatter(formattingLocale)(value)
}

export function createCodevalancheTranslator(
  locale: CodevalancheUiLocaleTag,
  options: CodevalancheTranslatorOptions = {},
): CodevalancheTranslator {
  const formattingLocale = resolveCodevalancheFormattingLocale(locale)
  const pseudo = options.pseudo === true
  // Only allocate Intl objects on first use. Plural grammar follows the
  // source bundle (at most this language and English), numbers the UI locale.
  const rules = new Map<CodevalancheUiLocaleTag, Intl.PluralRules>()
  const formatNumber = createNumberFormatter(formattingLocale)
  return {
    locale,
    formattingLocale,
    pseudo,
    has(key) {
      return resolveMessage(locale, key) !== null
    },
    t(key, values) {
      const resolved = resolveMessage(locale, key)
      if (!resolved) return key
      const count = typeof values?.count === "number" ? values.count : undefined
      const form = selectPluralForm(resolved.message, resolved.from, rules, count)
      const text = interpolate(form, values, formatNumber)
      return pseudo ? pseudolocalizeCodevalancheMessage(text) : text
    },
  }
}

/**
 * Which inventory keys a bundle still owes, and which it carries that the
 * inventory does not declare.
 *
 * Both directions matter: a missing key is an untranslated screen, and an extra
 * key is a string somebody translated for code that no longer exists — dead
 * weight a translator will keep re-reviewing forever.
 */
export function listCodevalancheMissingLocaleKeys(
  locale: CodevalancheUiLocaleTag,
  inventory: readonly string[],
): { readonly missing: readonly string[]; readonly extra: readonly string[] } {
  const bundle = getCodevalancheLocaleBundle(locale)
  if (!bundle) return { missing: [...inventory], extra: [] }
  const declared = new Set(inventory)
  const present = new Set(Object.keys(bundle.messages))
  return {
    missing: inventory.filter((key) => !present.has(key)),
    extra: [...present].filter((key) => !declared.has(key)).sort(),
  }
}
