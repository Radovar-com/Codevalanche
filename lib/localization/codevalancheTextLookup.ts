import { getCodevalancheLocaleBundle } from "./codevalancheLocaleBundleRegistry.ts"
import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"
import { CODEVALANCHE_ENGLISH_TEXTS, type CodevalanchePlainTextKey } from "./codevalancheEnglishTexts.ts"

/**
 * One text in one language, for code that has a locale and no translator.
 *
 * English answers while the language is still loading, exactly as the
 * translator does, so a label is never empty.
 */
export function readCodevalancheText(locale: CodevalancheUiLocaleTag, key: CodevalanchePlainTextKey): string {
  const text = getCodevalancheLocaleBundle(locale)?.messages[key]
  return typeof text === "string" ? text : CODEVALANCHE_ENGLISH_TEXTS[key] as string
}
