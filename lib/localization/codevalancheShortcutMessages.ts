import { getCodevalancheLocalizationSnapshot } from "./codevalancheLocalizationRuntime.ts"
import { readCodevalancheText } from "./codevalancheTextLookup.ts"

export function shortcutMessages(locale = getCodevalancheLocalizationSnapshot().resolution.resolvedLocale) {
  return {
    saveFailed: readCodevalancheText(locale, "copy.shortcuts.saveFailed"),
    terminalConflict: readCodevalancheText(locale, "copy.shortcuts.terminalConflict"),
  }
}
