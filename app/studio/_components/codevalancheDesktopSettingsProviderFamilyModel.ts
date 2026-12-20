import type {
  CodevalancheDesktopSettingsPanelModel,
  CodevalancheDesktopSettingsProviderRow,
} from "./codevalancheDesktopSettingsPanelModel.ts"

const LOCAL_CONNECTION_PROVIDER_IDS = ["creator-local", "lmstudio", "openai-compatible-local"] as const

export function listCodevalancheDesktopLocalConnectionRows(
  model: CodevalancheDesktopSettingsPanelModel,
): CodevalancheDesktopSettingsProviderRow[] {
  return LOCAL_CONNECTION_PROVIDER_IDS
    .map((providerId) => model.providerRows.find((row) => row.providerId === providerId))
    .filter((row): row is CodevalancheDesktopSettingsProviderRow => row !== undefined)
}
