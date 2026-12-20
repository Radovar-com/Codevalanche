import { getCodevalancheDesktopAiProviderDefinition } from "../desktop/codevalancheDesktopProviderCatalog.ts"
import { translateCodevalancheSettings } from "../localization/codevalancheSettingsLocalization.ts"

/** Catalogs the server reports that have no AI connection definition: product names, never ids on screen. */
const CATALOG_ONLY_PROVIDER_NAMES: Readonly<Record<string, string>> = { ollama: "Ollama" }

/** Resolve descriptive provider names at the UI's current locale, not in the server catalog. */
export function codevalancheProviderDisplayLabel(providerId: string, fallback?: string): string {
  return providerId === "openai-compatible-cloud"
    ? translateCodevalancheSettings("settings.aiConnections.compatibleCloudTitle")
    : fallback ?? getCodevalancheDesktopAiProviderDefinition(providerId)?.label
      ?? (Object.hasOwn(CATALOG_ONLY_PROVIDER_NAMES, providerId) ? CATALOG_ONLY_PROVIDER_NAMES[providerId] : undefined) ?? providerId
}
