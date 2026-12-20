"use client"
import { useEffect, useState } from "react"
import { useCodevalancheSession } from "@/lib/codevalanche/session/useCodevalancheSession"
import { fetchCodevalancheDesktopSettings } from "@/lib/desktop/settings/codevalancheDesktopSettingsClient"
import { createCodevalancheDesktopSettingsReader, CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT } from "@/lib/desktop/settings/codevalancheDesktopSettingsReadOrder"
import { buildCodevalancheDesktopSettingsProfileKey, readCodevalancheDesktopValidatedSettings, rememberCodevalancheDesktopValidatedSettings } from "@/lib/desktop/settings/codevalancheDesktopSettingsValidatedSnapshot"
import { createDefaultCodevalancheModelFavorites, normalizeCodevalancheModelFavorites, type CodevalancheModelFavoritesPreference } from "@/lib/desktop/settings/modelFavoritesSettings"

/**
 * An unresolved preference is null only while a read is in flight; it must not
 * masquerade as no favorites. A read that cannot be used, or a session with no
 * settings profile, leaves the picker on the native catalog instead of a
 * permanent "Loading favorites…".
 */
export function useCodevalancheModelFavorites(): CodevalancheModelFavoritesPreference | null {
  const { session } = useCodevalancheSession()
  const profileKey = buildCodevalancheDesktopSettingsProfileKey(session)
  const [value, setValue] = useState<{ profileKey: string | null; favorites: CodevalancheModelFavoritesPreference } | null>(null)
  useEffect(() => {
    if (!profileKey) return
    const remembered = readCodevalancheDesktopValidatedSettings(profileKey)
    let active = true, published = Boolean(remembered)
    if (remembered) setValue({ profileKey, favorites: normalizeCodevalancheModelFavorites(remembered.settings.modelFavorites) })
    const reader = createCodevalancheDesktopSettingsReader({
      key: profileKey,
      read: fetchCodevalancheDesktopSettings,
      select: result => {
        rememberCodevalancheDesktopValidatedSettings(profileKey, result)
        return normalizeCodevalancheModelFavorites(result.settings.modelFavorites)
      },
      publish: favorites => { published = true; setValue({ profileKey, favorites }) },
    })
    const changed = (event: Event) => {
      const detail = (event as CustomEvent<{ settingsProfileKey?: string | null }>).detail
      if (detail?.settingsProfileKey !== undefined && detail.settingsProfileKey !== profileKey) return
      reader.handleChanged(event)
    }
    window.addEventListener(CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT, changed)
    void reader.load().then(outcome => {
      if (active && !published && outcome === "unusable") setValue({ profileKey, favorites: createDefaultCodevalancheModelFavorites() })
    })
    return () => { active = false; reader.cancel(); window.removeEventListener(CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT, changed) }
  }, [profileKey])
  if (!profileKey) return createDefaultCodevalancheModelFavorites()
  return value && value.profileKey === profileKey ? value.favorites : null
}
