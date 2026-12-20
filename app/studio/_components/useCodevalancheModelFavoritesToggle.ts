"use client"
import { useCallback, useRef } from "react"
import { useCodevalancheSession } from "@/lib/codevalanche/session/useCodevalancheSession"
import { fetchCodevalancheDesktopSettings, saveCodevalancheDesktopSettings } from "@/lib/desktop/settings/codevalancheDesktopSettingsClient"
import { CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT } from "@/lib/desktop/settings/codevalancheDesktopSettingsReadOrder"
import { buildCodevalancheDesktopSettingsProfileKey, readCodevalancheDesktopValidatedSettings, rememberCodevalancheDesktopValidatedSettings } from "@/lib/desktop/settings/codevalancheDesktopSettingsValidatedSnapshot"
import {
  CODEVALANCHE_MODEL_FAVORITES_MAX,
  commitCodevalancheModelFavorite,
  createDefaultCodevalancheModelFavorites,
  removeCodevalancheModelFavorite,
  type CodevalancheModelFavorite,
  type CodevalancheModelFavoritesPreference,
} from "@/lib/desktop/settings/modelFavoritesSettings"
import { saveCodevalancheDesktopModelFavorites } from "./codevalancheDesktopSettingsPanelModel"

// The open model picker's star (Carbon, 24 Nov 2026). Kept apart from the
// favorites reader so the reader and its mounted-test stubs stay as they were.

/** What the picker's star adds: the model, and the harness or account it runs on when it names one. */
export type CodevalancheModelFavoriteToggleTarget = Pick<CodevalancheModelFavorite, "modelId" | "harnessId" | "accountId">
export type CodevalancheModelFavoriteToggleResult = "added" | "removed" | "limit_reached" | "failed"

function createFavoriteSlotId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID()
  return `fav-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * The plan of one star click on the favorites as they are now: remove the slot
 * the row already holds, else add the row's target first, unless all slots are
 * used. Pure, so the picker's star and its tests share one rule.
 */
export function planCodevalancheModelFavoriteToggle(
  current: CodevalancheModelFavoritesPreference,
  request: { readonly slotId: string | null; readonly target: CodevalancheModelFavoriteToggleTarget },
  newSlotId: string,
): { readonly result: Exclude<CodevalancheModelFavoriteToggleResult, "failed">; readonly next: CodevalancheModelFavoritesPreference } {
  if (request.slotId !== null && current.items.some(item => item.id === request.slotId)) {
    return { result: "removed", next: removeCodevalancheModelFavorite(current, request.slotId) }
  }
  if (current.items.length >= CODEVALANCHE_MODEL_FAVORITES_MAX) return { result: "limit_reached", next: current }
  return { result: "added", next: commitCodevalancheModelFavorite(current, request.target, newSlotId, false, true) }
}

/**
 * The picker's star: one compare-and-set through the same favorites save the
 * Settings dialog uses. The change is announced with modelAuthorityChanged
 * false: a favorite changes no model that can run, so the open picker's list
 * is not reloaded under the person's pointer.
 */
export function useCodevalancheModelFavoritesToggle(
  favorites: CodevalancheModelFavoritesPreference | null,
): (request: { readonly slotId: string | null; readonly target: CodevalancheModelFavoriteToggleTarget }) => Promise<CodevalancheModelFavoriteToggleResult> {
  const { session } = useCodevalancheSession()
  const profileKey = buildCodevalancheDesktopSettingsProfileKey(session)
  const savingRef = useRef(false)
  const latestRef = useRef(favorites)
  latestRef.current = favorites
  return useCallback(async (request) => {
    if (!profileKey || savingRef.current) return "failed"
    const preview = planCodevalancheModelFavoriteToggle(latestRef.current ?? createDefaultCodevalancheModelFavorites(), request, "preview")
    if (preview.result === "limit_reached") return "limit_reached"
    savingRef.current = true
    try {
      const base = readCodevalancheDesktopValidatedSettings(profileKey) ?? await fetchCodevalancheDesktopSettings()
      if (!base.ok || !base.writable) return "failed"
      const slotId = createFavoriteSlotId()
      let result: CodevalancheModelFavoriteToggleResult = "failed"
      const saved = await saveCodevalancheDesktopModelFavorites(
        base,
        fresh => { const plan = planCodevalancheModelFavoriteToggle(fresh, request, slotId); result = plan.result; return plan.next },
        (nextSettings, snapshot) => saveCodevalancheDesktopSettings(nextSettings, undefined, { expectedRevision: snapshot.revision }),
      )
      if (!saved.ok) return "failed"
      rememberCodevalancheDesktopValidatedSettings(profileKey, saved)
      window.dispatchEvent(new CustomEvent(CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT, {
        detail: { settingsProfileKey: profileKey, settingsResult: saved, modelAuthorityChanged: false },
      }))
      return result
    } catch {
      return "failed"
    } finally {
      savingRef.current = false
    }
  }, [profileKey])
}
