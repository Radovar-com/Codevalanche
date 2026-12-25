import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"
import { readCodevalancheText } from "./codevalancheTextLookup.ts"

export function connectionProofCopy(locale: CodevalancheUiLocaleTag) {
  return {
    unconfirmed: readCodevalancheText(locale, "copy.connectionProof.unconfirmed"),
    changed: readCodevalancheText(locale, "copy.connectionProof.changed"),
  }
}
