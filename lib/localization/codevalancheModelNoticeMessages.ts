import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"
import { readCodevalancheText } from "./codevalancheTextLookup.ts"

/** The model somebody asked for, against the one Claude says answered. */
export function modelNoticeCopy(locale: CodevalancheUiLocaleTag) {
  return {
    switched: readCodevalancheText(locale, "copy.modelNotice.switched"),
    observed: readCodevalancheText(locale, "copy.modelNotice.observed"),
  }
}
