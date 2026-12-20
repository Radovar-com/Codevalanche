import { getCodevalancheLocalizationSnapshot } from "../../../../lib/localization/codevalancheLocalizationRuntime.ts"
import { ALTERNATE_MODEL_REFUSALS } from "../../../../lib/localization/codevalancheAlternateModelMessages.ts"

export function readAlternateModelFailureCopy(raw: string, failedReason?: string | null): string | null {
  if (failedReason !== "continuation_context_incomplete" && raw !== "continuation_context_incomplete"
    && !raw.includes("The complete conversation context could not be transferred to this model.")) return null
  return ALTERNATE_MODEL_REFUSALS[getCodevalancheLocalizationSnapshot().translator.locale]
}
