import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"
import { readCodevalancheText } from "./codevalancheTextLookup.ts"

export function vercelReconnectCopy(locale: CodevalancheUiLocaleTag) {
  return readCodevalancheText(locale, "copy.vercelReconnect.notice")
}
