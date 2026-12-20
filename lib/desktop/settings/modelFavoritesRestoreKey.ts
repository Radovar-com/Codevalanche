import type { CodevalancheDesktopSettingsPreferenceKey } from "../codevalancheDesktopSettingsRestoreDefaults.ts"
import { createDefaultCodevalancheModelFavorites, normalizeCodevalancheModelFavorites } from "./modelFavoritesSettings.ts"
import { translateCodevalancheSettings as settingsT } from "../../localization/codevalancheSettingsLocalization.ts"

/** Restore defaults for favorite models: the product default is an empty list, never seeded models. */
export const CODEVALANCHE_MODEL_FAVORITES_RESTORE_KEY: CodevalancheDesktopSettingsPreferenceKey = {
  id: "modelFavorites",
  get label() { return settingsT("settings.favorites.title") },
  store: "desktopSettings",
  ownsPath: (path) => path === "modelFavorites" || path.startsWith("modelFavorites."),
  read: (scope) => normalizeCodevalancheModelFavorites(scope.desktopSettings.modelFavorites),
  write: (scope, value) => ({ ...scope, desktopSettings: { ...scope.desktopSettings, modelFavorites: normalizeCodevalancheModelFavorites(value) } }),
  resolveDefault: () => ({ state: "resolved", value: createDefaultCodevalancheModelFavorites(), provenance: settingsT("settings.restore.source.noFavorites") }),
  format: (value) => normalizeCodevalancheModelFavorites(value).items.map(item => item.modelId).join(", ") || settingsT("settings.restore.value.empty"),
}
