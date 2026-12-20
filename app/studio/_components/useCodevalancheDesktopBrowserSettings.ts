import { useEffect, useState } from "react"

import { normalizeCodevalancheDesktopBrowserSettings, type CodevalancheDesktopBrowserSettings } from "@/lib/desktop/codevalancheDesktopSettings"
import { fetchCodevalancheDesktopSettings } from "@/lib/desktop/settings/codevalancheDesktopSettingsClient"
import {
  createCodevalancheDesktopSettingsReader,
  CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT as CODEVALANCHE_DESKTOP_SETTINGS_CHANGED,
} from "@/lib/desktop/settings/codevalancheDesktopSettingsReadOrder"

/** Raised by the settings dialog after a successful save; every reader reloads. */
export const CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT = CODEVALANCHE_DESKTOP_SETTINGS_CHANGED

/**
 * The Browser block of settings.json as the renderer sees it: `null` until the
 * first read lands, then kept fresh on every settings save. A read that fails
 * (no fetch in a harness, a sidecar not yet up) leaves the value as it was,
 * so callers fall back to today's behaviour rather than throwing.
 */
export function useCodevalancheDesktopBrowserSettings(): CodevalancheDesktopBrowserSettings | null {
  const [settings, setSettings] = useState<CodevalancheDesktopBrowserSettings | null>(null)

  useEffect(() => {
    // Ordered, not merely cancelled on unmount: the mount read and the read the
    // save's event starts overlap, and the older reply used to win whenever it
    // came back second. A confirmed save is adopted directly from the event.
    const reader = createCodevalancheDesktopSettingsReader({
      read: () => fetchCodevalancheDesktopSettings(),
      select: (result) => normalizeCodevalancheDesktopBrowserSettings(result.settings.browser),
      publish: setSettings,
    })
    void reader.load()
    const onChanged = (event: Event) => reader.handleChanged(event)
    window.addEventListener(CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT, onChanged)
    return () => {
      reader.cancel()
      window.removeEventListener(CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT, onChanged)
    }
  }, [])

  return settings
}
