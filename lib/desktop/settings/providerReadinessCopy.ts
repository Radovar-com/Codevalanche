import { translateCodevalancheSettings as settingsT } from "../../localization/codevalancheSettingsLocalization.ts"
import type { CodevalancheDesktopProviderReadiness } from "../codevalancheDesktopSettings.ts"

/**
 * The sentence a reader sees for a provider's readiness, chosen by the closed
 * `status` word (and whether the provider is local), never by the English
 * `message` the server and the runtime record for logs. A new status that has no
 * sentence yet reads as the "unavailable" one, so no recorded English or code
 * reaches the interface.
 */
export function describeCodevalancheProviderReadiness(readiness: Pick<CodevalancheDesktopProviderReadiness, "status" | "isLocal">): string {
  switch (readiness.status) {
    case "ready": return settingsT("settings.providers.readiness.ready")
    case "disabled": return settingsT("settings.providers.readiness.disabled")
    case "missing_secret": return settingsT("settings.providers.readiness.missingKey")
    case "not_signed_in": return settingsT("settings.providers.readiness.notSignedIn")
    case "mode_excluded": return settingsT("settings.providers.readiness.modeExcluded")
    case "unknown_provider": return settingsT("settings.providers.readiness.unknownProvider")
    default: return settingsT(readiness.isLocal ? "settings.providers.readiness.localUnavailable" : "settings.providers.readiness.remoteUnavailable")
  }
}
