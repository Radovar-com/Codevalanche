/** Codevalanche's sentence for a selected model that cannot run on this PC. */
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheChatModelOption } from "./codevalancheStudioModelPickerCatalog.ts"

export function buildCodevalancheDesktopSelectedModelUnavailableMessage(
  model: CodevalancheChatModelOption | null | undefined,
  modelId: string,
): string {
  const label = model?.label?.trim() || modelId || studioT("studio.modelRouting.selectedModel")
  return studioT(readCodevalancheDesktopModelUnavailableKey(model?.providerStatus), { model: label })
}

/** One whole sentence per status, so each language can place the model name where it reads naturally. */
function readCodevalancheDesktopModelUnavailableKey(status: CodevalancheChatModelOption["providerStatus"] | undefined) {
  switch (status) {
    case "missing_secret":
      return "studio.modelRouting.unavailable.missingSecret" as const
    case "not_signed_in":
      return "studio.modelRouting.unavailable.notSignedIn" as const
    case "mode_excluded":
      return "studio.modelRouting.unavailable.modeExcluded" as const
    case "disabled":
      return "studio.modelRouting.unavailable.disabled" as const
    case "degraded":
      return "studio.modelRouting.unavailable.degraded" as const
    case "ready":
      return "studio.modelRouting.unavailable.notRunnable" as const
    default:
      return "studio.modelRouting.unavailable.notAvailable" as const
  }
}
