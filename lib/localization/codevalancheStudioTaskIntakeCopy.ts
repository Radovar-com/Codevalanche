import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"
import { readCodevalancheText } from "./codevalancheTextLookup.ts"

export function studioTaskIntakeCopy(locale: CodevalancheUiLocaleTag) {
  return {
    review: readCodevalancheText(locale, "copy.taskIntake.review"),
    existing: readCodevalancheText(locale, "copy.taskIntake.existing"),
    project: readCodevalancheText(locale, "copy.taskIntake.project"),
    instruction: readCodevalancheText(locale, "copy.taskIntake.instruction"),
    remove: readCodevalancheText(locale, "copy.taskIntake.remove"),
    duplicate: readCodevalancheText(locale, "copy.taskIntake.duplicate"),
  }
}
