import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"
import { readCodevalancheText } from "./codevalancheTextLookup.ts"

export function quotaResumeCopy(locale: CodevalancheUiLocaleTag) {
  return {
    // The reset is a lower bound. Readiness is checked again by the background worker.
    retry: readCodevalancheText(locale, "copy.quotaResume.retry"),
    // The provider reported a limit. Passing the reset time never proves readiness.
    observed: readCodevalancheText(locale, "copy.quotaResume.observed"),
    waiting: readCodevalancheText(locale, "copy.quotaResume.waiting"),
    unknown: readCodevalancheText(locale, "copy.quotaResume.unknown"),
  }
}
