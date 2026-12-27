import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"
import { readCodevalancheText } from "./codevalancheTextLookup.ts"

export function supabaseReconnectCopy(locale: CodevalancheUiLocaleTag) {
  return {
    read: readCodevalancheText(locale, "copy.supabaseReconnect.read"),
    change: readCodevalancheText(locale, "copy.supabaseReconnect.change"),
    scope: readCodevalancheText(locale, "copy.supabaseReconnect.scope"),
  }
}
