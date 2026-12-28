import { ArcadeError } from "../../lib/contracts/arcade/errors.ts"
import type { ArcadeShell } from "../../lib/localization/arcade/shell/en.ts"
import { loadEngineLocale } from "../../lib/localization/arcade/engine-locale.ts"
import { arcadeLanguage, type ArcadeLanguage } from "../../lib/localization/arcade/language.ts"
import { shellLoaders as loaders } from "../../lib/localization/arcade/loaders.ts"

type ArcadeValues = Readonly<Record<string, string | number>>
export type StudioLookup = (key: string, values?: ArcadeValues) => string
type ArcadeKey = keyof ArcadeShell["messages"]
export type ArcadeTranslator = {
  (key: ArcadeKey, values?: ArcadeValues): string
  readonly locale: string
  readonly formattingLocale: string
  number(value: number): string
}

const loaded = new Map<ArcadeLanguage, ArcadeShell>()
const requests = new Map<ArcadeLanguage, Promise<void>>()

/** Await once before rendering Arcade, and again for the destination locale on a language change. */
export function loadArcadeLocale(locale: string): Promise<void> {
  const language = arcadeLanguage(locale)
  const pending = requests.get(language)
  if (pending) return pending
  const request = Promise.all([loaders[language](),loadEngineLocale(language)]).then(([{ default: bundle }]) => {
    if (bundle.locale !== language) throw new ArcadeError("copy_mismatch", language)
    loaded.set(language, bundle)
  }).catch(error => {
    requests.delete(language)
    throw error
  })
  requests.set(language, request)
  return request
}

/** Read the module singleton without initiating imports or falling back to a previous session. */
export function arcadeShell(locale: string): ArcadeShell {
  const language = arcadeLanguage(locale)
  const bundle = loaded.get(language)
  if (!bundle) throw new ArcadeError("copy_not_loaded", language)
  return bundle
}

// Reuse equivalent Studio controls when the host supplies them.
const shared: Partial<Record<ArcadeKey, string>> = {
  "arcade.close": "studio.core.close",
  "arcade.cancel": "studio.core.cancel",
  "arcade.loading": "studio.core.loading",
  "arcade.retry": "studio.core.tryAgain",
  "arcade.panelError": "studio.core.panelCouldNotBeDisplayed",
}

function canonical(locale: string, fallback: string): string {
  try {
    return Intl.getCanonicalLocales(locale.trim().replaceAll("_", "-"))[0] ?? fallback
  } catch {
    return fallback
  }
}

/** Pass translator.t from useCodevalancheStudioLocalization(). The hook's
 * separate t is restricted to Studio's generated inventory. */
export function createArcadeTranslator(
  locale: string,
  studioTranslate?: StudioLookup,
  formattingLocale = locale,
): ArcadeTranslator {
  const tag = canonical(locale, "en")
  const local = arcadeShell(tag).messages
  const format = canonical(formattingLocale, tag)
  let formatter: Intl.NumberFormat | undefined
  function number(value: number) {
    formatter ??= new Intl.NumberFormat(format)
    return formatter.format(value)
  }
  function lookup(key: string, values?: ArcadeValues) {
    const text = studioTranslate?.(key, values)
    return text && text !== key && text.trim() ? text : undefined
  }
  function translate(key: ArcadeKey, values?: ArcadeValues): string {
    const alias = shared[key]
    const studio = lookup(key, values) ?? (alias && lookup(alias, values))
    if (studio) return studio
    const template = local[key] ?? key
    if (!values) return template
    return template.replace(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g, (token, name: string) => {
      if (!Object.hasOwn(values, name)) return token
      const value = values[name]
      return typeof value === "number" ? number(value) : value
    })
  }
  return Object.assign(translate, { locale: tag, formattingLocale: format, number })
}
