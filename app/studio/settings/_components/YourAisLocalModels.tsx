"use client"

import { showStudioFeedbackToast } from "@/app/_components/studioFeedbackToast"
import { isCodevalancheStudioRetiredPickerModel } from "@/app/studio/_components/codevalancheStudioModelPickerCatalog"
import { listCodevalancheStudioFavoriteCatalogOptions } from "@/app/studio/_components/codevalancheStudioModelFavorites"
import {
  CODEVALANCHE_MODEL_FAVORITES_MAX, commitCodevalancheModelFavorite,
  type CodevalancheModelFavoritesPreference, type CodevalancheModelFavoritesUpdate,
} from "@/lib/desktop/settings/modelFavoritesSettings"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { CodevalancheDesktopSettingsLocalAiSection } from "./CodevalancheDesktopSettingsLocalAiSection"
import { useCodevalancheSettingsProviderCatalogSnapshot } from "./SettingsProviderCatalogState"

/**
 * Owner, 11 Nov 2026: the side of "Your AIs" that holds this PC's models. Favorites
 * are shared by every AI, so a model of this PC goes to them from its own menu:
 * "Add to favorites" is there only while the model list offers that model, it
 * is not a favorite yet and a slot is free. With all six taken, the favorites
 * row above is where one is replaced; nothing is removed for the person.
 */
export function YourAisLocalModels(input: {
  appDefaultModelId: string | null
  view: "main" | "discover" | "advanced"
  onViewChange: (view: "main" | "discover" | "advanced") => void
  favorites: {
    preference: CodevalancheModelFavoritesPreference | null
    disabled: boolean
    onChange: (next: CodevalancheModelFavoritesUpdate) => Promise<boolean>
  }
}) {
  const snapshot = useCodevalancheSettingsProviderCatalogSnapshot()
  const { preference, disabled, onChange } = input.favorites
  const offered = !snapshot || snapshot.answerError ? []
    : listCodevalancheStudioFavoriteCatalogOptions(snapshot.presentation).filter(option => !isCodevalancheStudioRetiredPickerModel(option))
  const writable = !disabled && preference !== null && preference.items.length < CODEVALANCHE_MODEL_FAVORITES_MAX
  return <CodevalancheDesktopSettingsLocalAiSection embedded view={input.view} onViewChange={input.onViewChange} appDefaultModelId={input.appDefaultModelId}
    favoriteShortcut={writable ? {
      canAdd: modelId => offered.some(option => option.id === modelId) && !preference.items.some(item => item.modelId === modelId),
      add: async (modelId, name) => {
        const slotId = typeof crypto.randomUUID === "function" ? crypto.randomUUID()
          : Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("")
        let saved = false
        try { saved = await onChange(current => commitCodevalancheModelFavorite(current, { modelId }, slotId, false)) } catch { saved = false }
        showStudioFeedbackToast(saved ? { kind: "success", message: settingsT("settings.localModels.library.addedToFavorites", { model: name }) }
          : { kind: "error", message: settingsT("settings.favorites.saveFailed") })
      },
    } : null} />
}
