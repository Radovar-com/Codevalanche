import { CODEVALANCHE_ENGLISH_TEXTS } from "./codevalancheEnglishTexts.ts"
import { GENERATED_LANGUAGE_LOADERS } from "./generated/loaders.ts"
import { readLoadedCodevalancheLocale, registerLoadedCodevalancheLocale } from "./codevalancheLoadedLocale.ts"
import { CodevalancheLocalizationError } from "./localizationErrors.ts"
import type { CodevalancheLocaleBundle, CodevalancheLocaleMessage } from "./codevalancheLocaleBundleContract.ts"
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
 * `texts/languages.json` is the list: a language marked `draft` there is left
 * out of the generated loaders until its texts are complete.
 */
const BUNDLE_VERSION = "3.0.0"

const LOADERS: Readonly<Partial<Record<CodevalancheUiLocaleTag, () => Promise<readonly unknown[]>>>> = GENERATED_LANGUAGE_LOADERS

function createBundle(tag: CodevalancheUiLocaleTag, parts: readonly unknown[]): CodevalancheLocaleBundle {
  return completeCodevalancheLocaleBundlePluralForms({
    locale: tag,
    version: BUNDLE_VERSION,
    provenance: `lib/localization/texts/${tag}`,
    messages: Object.assign({}, ...parts) as Record<string, CodevalancheLocaleMessage>,
  })
}

registerLoadedCodevalancheLocale("en", createBundle("en", [CODEVALANCHE_ENGLISH_TEXTS]))
const BUNDLE_LOADS = new Map<CodevalancheUiLocaleTag, Promise<CodevalancheLocaleBundle>>()

export function getCodevalancheLocaleBundle(tag: CodevalancheUiLocaleTag): CodevalancheLocaleBundle | null {
  return readLoadedCodevalancheLocale(tag)
}

export function loadCodevalancheLocaleBundle(
  tag: CodevalancheUiLocaleTag,
): Promise<CodevalancheLocaleBundle | null> {
  const loaded = getCodevalancheLocaleBundle(tag)
  if (loaded) return Promise.resolve(loaded)
  const load = LOADERS[tag]
  if (!load) return Promise.resolve(null)
  const pending = BUNDLE_LOADS.get(tag)
  if (pending) return pending

  const operation = load()
    .then((parts) => {
      if (parts.some((part) => typeof part !== "object" || part === null)) {
        throw new CodevalancheLocalizationError("codevalanche_locale_bundle_manifest_mismatch", `codevalanche_locale_bundle_manifest_mismatch:${tag}`)
      }
      return createBundle(tag, parts)
    })
    .then((bundle) => {
      registerLoadedCodevalancheLocale(tag, bundle)
      return bundle
    })
    .finally(() => {
      if (BUNDLE_LOADS.get(tag) === operation) BUNDLE_LOADS.delete(tag)
    })
  BUNDLE_LOADS.set(tag, operation)
  return operation
}

export function hasCodevalancheLocaleBundle(tag: CodevalancheUiLocaleTag): boolean {
  return tag === CODEVALANCHE_DEFAULT_UI_LOCALE || LOADERS[tag] !== undefined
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
    const translated = hasCodevalancheLocaleBundle(tag)
    return {
      tag,
      translated,
      servedBy: translated ? tag : CODEVALANCHE_DEFAULT_UI_LOCALE,
      bundleVersion: translated ? BUNDLE_VERSION : null,
    }
  })
}
