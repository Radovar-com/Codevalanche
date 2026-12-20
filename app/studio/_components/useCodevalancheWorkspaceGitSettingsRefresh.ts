import { useEffect, useRef } from "react"
import { useCodevalancheSession } from "@/lib/codevalanche/session/useCodevalancheSession"
import { normalizeCodevalancheDesktopGitSettings } from "@/lib/desktop/codevalancheDesktopSettings"
import { buildCodevalancheDesktopSettingsProfileKey, readCodevalancheDesktopValidatedSettings } from "@/lib/desktop/settings/codevalancheDesktopSettingsValidatedSnapshot"

/** Invalidate the card's read, never adopt global effective values as overrides. */
export function useCodevalancheWorkspaceGitSettingsRefresh(workspaceId: string | null, load: () => Promise<void>) {
  const { session } = useCodevalancheSession()
  const profileKey = buildCodevalancheDesktopSettingsProfileKey(session)
  const scope = `${profileKey ?? ""}\u0001${workspaceId ?? ""}`
  const observed = useRef<{ scope: string; signature: string | null } | null>(null)
  if (observed.current?.scope !== scope) {
    const cached = readCodevalancheDesktopValidatedSettings(profileKey)
    observed.current = { scope, signature: cached?.ok ? JSON.stringify(normalizeCodevalancheDesktopGitSettings(cached.settings.git)) : null }
  }
  useEffect(() => {
    if (!workspaceId || !profileKey || typeof window === "undefined") return
    const events = window
    const changed = (event: Event) => {
      if (observed.current?.scope !== scope) return
      const detail = (event as CustomEvent<{
        settingsProfileKey?: unknown
        settingsResult?: { ok?: boolean; settings?: { git?: unknown } }
      }>).detail
      if (detail?.settingsProfileKey !== profileKey || detail.settingsResult?.ok !== true) return
      const git = detail.settingsResult.settings?.git
      if (!git || typeof git !== "object" || Array.isArray(git)) return
      const signature = JSON.stringify(normalizeCodevalancheDesktopGitSettings(git))
      if (observed.current.signature === signature) return
      observed.current.signature = signature
      // The existing load owns read-order fencing, authoritative source labels,
      // override precedence and error presentation for the current workspace.
      void load()
    }
    events.addEventListener("codevalanche-desktop-settings-changed", changed)
    return () => events.removeEventListener("codevalanche-desktop-settings-changed", changed)
  }, [load, profileKey, scope, workspaceId])
}
