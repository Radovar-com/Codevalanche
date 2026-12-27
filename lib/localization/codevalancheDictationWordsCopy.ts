import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"
import { readCodevalancheText } from "./codevalancheTextLookup.ts"

export function dictationWordsCopy(locale: CodevalancheUiLocaleTag) {
  return {
    protect: readCodevalancheText(locale, "copy.dictationWords.protect"),
    ignore: readCodevalancheText(locale, "copy.dictationWords.ignore"),
    enable: readCodevalancheText(locale, "copy.dictationWords.enable"),
    hint: readCodevalancheText(locale, "copy.dictationWords.hint"),
  }
}
