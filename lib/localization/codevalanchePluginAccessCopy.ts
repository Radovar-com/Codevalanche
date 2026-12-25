import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"
import { readCodevalancheText } from "./codevalancheTextLookup.ts"

export function pluginAccessCopy(locale: CodevalancheUiLocaleTag) {
  return {
    target: readCodevalancheText(locale, "copy.pluginAccess.target"),
    notice: readCodevalancheText(locale, "copy.pluginAccess.notice"),
    update: readCodevalancheText(locale, "copy.pluginAccess.update"),
  }
}
