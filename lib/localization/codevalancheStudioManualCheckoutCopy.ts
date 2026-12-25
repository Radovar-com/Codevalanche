import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"
import { readCodevalancheText } from "./codevalancheTextLookup.ts"

export function manualCheckoutNotice(locale: CodevalancheUiLocaleTag) {
  return readCodevalancheText(locale, "copy.manualCheckout.notice")
}

export function manualCheckoutRecovery(locale: CodevalancheUiLocaleTag) {
  return {
    message: readCodevalancheText(locale, "copy.manualCheckout.message"),
    action: readCodevalancheText(locale, "copy.manualCheckout.action"),
  }
}
