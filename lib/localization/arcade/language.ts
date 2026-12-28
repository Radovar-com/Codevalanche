import { getCodevalancheLocaleDefinition, type CodevalancheUiLocaleTag } from "../codevalancheLocaleCatalog.ts"
import { matchCodevalancheSystemLocale } from "../codevalancheSystemLocaleMatch.ts"

/** Arcade speaks the languages of the app, and finds them the way the app does. */
export type ArcadeLanguage = CodevalancheUiLocaleTag

export function arcadeLanguage(locale: string): ArcadeLanguage {
  return matchCodevalancheSystemLocale(locale)?.tag ?? "en"
}

export const textDirection = (locale: string) => getCodevalancheLocaleDefinition(arcadeLanguage(locale)).direction
