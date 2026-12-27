import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"
import { readCodevalancheText } from "./codevalancheTextLookup.ts"

export function alternateModelRefusal(locale: CodevalancheUiLocaleTag): string {
  return readCodevalancheText(locale, "copy.alternateModel.refused")
}

export function alternateModelCopy(locale: CodevalancheUiLocaleTag, model: string) {
  return {
    message: readCodevalancheText(locale, "copy.alternateModel.message"),
    button: readCodevalancheText(locale, "copy.alternateModel.button").replace("{model}", () => model),
    refused: alternateModelRefusal(locale),
  }
}
