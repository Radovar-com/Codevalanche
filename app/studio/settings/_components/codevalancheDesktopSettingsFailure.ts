import { translateCodevalancheSettings as settingsT } from "../../../../lib/localization/codevalancheSettingsLocalization.ts"
import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { localizeCodevalancheFailure } from "../../../../lib/localization/codevalancheLocalizedFailure.ts"
import { CODEVALANCHE_SETTINGS_MESSAGES_EN } from "../../../../lib/localization/bundles/enSettings.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../../../../lib/localization/bundles/enStudio.ts"
export { readCodevalancheFailureTechnicalText } from "../../../../lib/agent/codevalancheUserFacingFailure.ts"

// These sentences originate in the Settings dialog. Match only owned copy;
// arbitrary system prose, codes and interpolated technical details are not copy.
const SETTINGS_FAILURE_KEYS = [
  "settings.localModels.modelSettings.unsupportedSaved",
  "settings.dialog.operationFailedPlain",
  "settings.dialog.couldNotLoadDesktopSettings",
  "settings.dialog.couldNotRefreshDesktopSettings",
  "settings.dialog.couldNotUpdateCodexSignIn",
  "settings.dialog.providerSyncFailed",
  "settings.dialog.providerOrderSaveFailed",
  "settings.dialog.codexProviderSyncFailed",
  "settings.dialog.codexSignOutCompletedButCodevalancheCouldNot",
  "settings.common.settingsStorageIsNotWritableYet",
  "settings.navigation.secureSettingsStorageUnavailable",
] as const

export function localizeCodevalancheDesktopSettingsFailure(cause: string | null): string | null {
  if (!cause) return null
  const retryHint = studioT("studio.failure.retryHint")
  // English source copy too: an error stored before a language switch keeps its meaning.
  const known = SETTINGS_FAILURE_KEYS.find(key => [settingsT(key), CODEVALANCHE_SETTINGS_MESSAGES_EN[key]].some(copy => copy === cause || `${copy} ${retryHint}` === cause || `${copy} ${CODEVALANCHE_STUDIO_MESSAGES_EN["studio.failure.retryHint"]}` === cause))
  // An unrecognized failure is not evidence about secure storage: say only that the operation failed.
  if (!known || known === "settings.dialog.operationFailedPlain") return localizeCodevalancheFailure(cause, settingsT("settings.dialog.operationFailedPlain"), studioT)
  if (known === "settings.localModels.modelSettings.unsupportedSaved") return settingsT(known)
  return `${settingsT(known)} ${retryHint}`
}
