import { CODEVALANCHE_LOCALE_BUNDLE_EN } from "./bundles/en.ts"
import { CodevalancheLocalizationError } from "./localizationErrors.ts"
import type { CodevalancheLocaleBundle } from "./codevalancheLocaleBundleContract.ts"
import {
  CODEVALANCHE_DEFAULT_UI_LOCALE,
  CODEVALANCHE_UI_LOCALE_TAGS,
  resolveCodevalancheFormattingLocale,
  type CodevalancheUiLocaleTag,
} from "./codevalancheLocaleCatalog.ts"

function completeCodevalancheLocaleBundlePluralForms(
  bundle: CodevalancheLocaleBundle,
): CodevalancheLocaleBundle {
  const categories = new Intl.PluralRules(
    resolveCodevalancheFormattingLocale(bundle.locale as CodevalancheUiLocaleTag),
  ).resolvedOptions().pluralCategories

  const messages = Object.fromEntries(Object.entries(bundle.messages).map(([key, message]) => {
    if (typeof message === "string") return [key, message]
    const fallback = message.other ?? Object.values(message).find((value) => typeof value === "string")
    if (fallback === undefined) return [key, message]
    const completed = Object.fromEntries(categories.map((category) => [
      category,
      message[category] ?? fallback,
    ]))
    // Materialize the locale's exact CLDR surface once at registration. This
    // drops English-only categories for one-form languages and fills categories
    // such as Romance `many` with their grammatically identical `other` form.
    return [key, Object.freeze(completed)]
  }))
  return Object.freeze({
    ...bundle,
    messages: Object.freeze(messages),
  })
}

/**
 * Which languages actually carry strings today.
 *
 * A locale is in the SELECTOR because the product offers it; a locale is in
 * this registry because its strings were authored and structurally reviewed.
 * Those are different facts
 * and the UI is required to tell them apart — an offered-but-untranslated
 * language must say so on screen rather than quietly render English and let the
 * user conclude the setting is broken.
 *
 * Adding a language here is the only step needed to switch it from
 * "falls back, and says so" to "translated". The bundle tests then hold it to
 * the full key inventory.
 */
type CodevalancheLocaleBundleDefinition = {
  readonly version: string
  readonly load: () => Promise<CodevalancheLocaleBundle>
}

const TRANSLATED_BUNDLE_VERSION = "2.0.3"
const BUNDLE_DEFINITIONS = Object.freeze({
  en: {
    version: CODEVALANCHE_LOCALE_BUNDLE_EN.version,
    load: () => Promise.resolve(CODEVALANCHE_LOCALE_BUNDLE_EN),
  },
  ar: { version: TRANSLATED_BUNDLE_VERSION, load: () => import("./bundles/ar.ts").then((module) => module.CODEVALANCHE_LOCALE_BUNDLE_AR) },
  de: { version: TRANSLATED_BUNDLE_VERSION, load: () => import("./bundles/de.ts").then((module) => module.CODEVALANCHE_LOCALE_BUNDLE_DE) },
  es: { version: TRANSLATED_BUNDLE_VERSION, load: () => import("./bundles/es.ts").then((module) => module.CODEVALANCHE_LOCALE_BUNDLE_ES) },
  fr: { version: TRANSLATED_BUNDLE_VERSION, load: () => import("./bundles/fr.ts").then((module) => module.CODEVALANCHE_LOCALE_BUNDLE_FR) },
  hi: { version: TRANSLATED_BUNDLE_VERSION, load: () => import("./bundles/hi.ts").then((module) => module.CODEVALANCHE_LOCALE_BUNDLE_HI) },
  id: { version: TRANSLATED_BUNDLE_VERSION, load: () => import("./bundles/id.ts").then((module) => module.CODEVALANCHE_LOCALE_BUNDLE_ID) },
  it: { version: TRANSLATED_BUNDLE_VERSION, load: () => import("./bundles/it.ts").then((module) => module.CODEVALANCHE_LOCALE_BUNDLE_IT) },
  ja: { version: TRANSLATED_BUNDLE_VERSION, load: () => import("./bundles/ja.ts").then((module) => module.CODEVALANCHE_LOCALE_BUNDLE_JA) },
  ko: { version: TRANSLATED_BUNDLE_VERSION, load: () => import("./bundles/ko.ts").then((module) => module.CODEVALANCHE_LOCALE_BUNDLE_KO) },
  "pt-BR": { version: TRANSLATED_BUNDLE_VERSION, load: () => import("./bundles/ptBR.ts").then((module) => module.CODEVALANCHE_LOCALE_BUNDLE_PT_BR) },
  ro: { version: TRANSLATED_BUNDLE_VERSION, load: () => import("./bundles/ro.ts").then((module) => module.CODEVALANCHE_LOCALE_BUNDLE_RO) },
  ru: { version: TRANSLATED_BUNDLE_VERSION, load: () => import("./bundles/ru.ts").then((module) => module.CODEVALANCHE_LOCALE_BUNDLE_RU) },
  ta: { version: TRANSLATED_BUNDLE_VERSION, load: () => import("./bundles/ta.ts").then((module) => module.CODEVALANCHE_LOCALE_BUNDLE_TA) },
  tr: { version: TRANSLATED_BUNDLE_VERSION, load: () => import("./bundles/tr.ts").then((module) => module.CODEVALANCHE_LOCALE_BUNDLE_TR) },
  vi: { version: TRANSLATED_BUNDLE_VERSION, load: () => import("./bundles/vi.ts").then((module) => module.CODEVALANCHE_LOCALE_BUNDLE_VI) },
  "zh-Hans": { version: TRANSLATED_BUNDLE_VERSION, load: () => import("./bundles/zhHans.ts").then((module) => module.CODEVALANCHE_LOCALE_BUNDLE_ZH_HANS) },
  "zh-Hant": { version: TRANSLATED_BUNDLE_VERSION, load: () => import("./bundles/zhHant.ts").then((module) => module.CODEVALANCHE_LOCALE_BUNDLE_ZH_HANT) },
} satisfies Readonly<Record<CodevalancheUiLocaleTag, CodevalancheLocaleBundleDefinition>>)

const BUNDLES: Partial<Record<CodevalancheUiLocaleTag, CodevalancheLocaleBundle>> = {
  en: completeCodevalancheLocaleBundlePluralForms(CODEVALANCHE_LOCALE_BUNDLE_EN),
}
const BUNDLE_LOADS = new Map<CodevalancheUiLocaleTag, Promise<CodevalancheLocaleBundle>>()

export function getCodevalancheLocaleBundle(tag: CodevalancheUiLocaleTag): CodevalancheLocaleBundle | null {
  return BUNDLES[tag] ?? null
}

export function loadCodevalancheLocaleBundle(
  tag: CodevalancheUiLocaleTag,
): Promise<CodevalancheLocaleBundle | null> {
  const loaded = BUNDLES[tag]
  if (loaded) return Promise.resolve(loaded)
  const definition = BUNDLE_DEFINITIONS[tag]
  if (!definition) return Promise.resolve(null)
  const pending = BUNDLE_LOADS.get(tag)
  if (pending) return pending

  const operation = definition.load()
    .then((bundle) => {
      if (bundle.locale !== tag || bundle.version !== definition.version) {
        throw new CodevalancheLocalizationError("codevalanche_locale_bundle_manifest_mismatch", `codevalanche_locale_bundle_manifest_mismatch:${tag}`)
      }
      return bundle
    })
    .then((bundle) => completeCodevalancheLocaleBundlePluralForms(bundle))
    .then((bundle) => {
      BUNDLES[tag] = bundle
      return bundle
    })
    .finally(() => {
      if (BUNDLE_LOADS.get(tag) === operation) BUNDLE_LOADS.delete(tag)
    })
  BUNDLE_LOADS.set(tag, operation)
  return operation
}

export function hasCodevalancheLocaleBundle(tag: CodevalancheUiLocaleTag): boolean {
  return BUNDLE_DEFINITIONS[tag] !== undefined
}

export async function listCodevalancheLocaleBundles(): Promise<readonly CodevalancheLocaleBundle[]> {
  const bundles = await Promise.all(CODEVALANCHE_UI_LOCALE_TAGS.map(loadCodevalancheLocaleBundle))
  return bundles.filter((bundle): bundle is CodevalancheLocaleBundle => bundle !== null)
}

type CodevalancheLocaleCoverage = {
  readonly tag: CodevalancheUiLocaleTag
  readonly translated: boolean
  /** The locale whose strings a user of `tag` actually reads today. */
  readonly servedBy: CodevalancheUiLocaleTag
  readonly bundleVersion: string | null
}

/**
 * The honest coverage table, for the UI and for the report.
 *
 * Deliberately derived from the registry rather than hand-maintained: a list
 * that claims a language is translated while no bundle exists is precisely the
 * dishonesty this is meant to prevent.
 */
export function listCodevalancheLocaleCoverage(): readonly CodevalancheLocaleCoverage[] {
  return CODEVALANCHE_UI_LOCALE_TAGS.map((tag) => {
    const definition = BUNDLE_DEFINITIONS[tag]
    return {
      tag,
      translated: definition !== undefined,
      servedBy: definition ? tag : CODEVALANCHE_DEFAULT_UI_LOCALE,
      bundleVersion: definition?.version ?? null,
    }
  })
}
