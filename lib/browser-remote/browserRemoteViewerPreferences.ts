import { createDefaultCodevalancheDesktopLocalizationSettings, normalizeCodevalancheDesktopLocalizationSettings, type CodevalancheDesktopLocalizationSettings } from "../desktop/localization/codevalancheDesktopLocalizationSettings.ts"

const VIEWER_LOCALIZATION_KEY = "codevalanche-browser-viewer-localization-v1"
interface BrowserRemoteViewerPreferencesSnapshot {
  readonly localization: CodevalancheDesktopLocalizationSettings
  readonly writable: boolean
  readonly saving: false
  /** A code, never a sentence: the page words it in the reader's language. */
  readonly error: "read_failed" | "save_failed" | null
}

/** Public UI preferences only. Pairing credentials belong exclusively to Sol2's encrypted vault. */
export function createBrowserRemoteViewerPreferencesStore(storage: Pick<Storage, "getItem" | "setItem">) {
  let snapshot: BrowserRemoteViewerPreferencesSnapshot = { localization: createDefaultCodevalancheDesktopLocalizationSettings(), writable: true, saving: false, error: null }
  const listeners = new Set<() => void>()
  try {
    const saved = storage.getItem(VIEWER_LOCALIZATION_KEY)
    if (saved !== null) {
      const parsed: unknown = JSON.parse(saved)
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !("version" in parsed) || parsed.version !== 1 || !("localization" in parsed)) throw Error("invalid viewer preferences")
      snapshot = { ...snapshot, localization: normalizeCodevalancheDesktopLocalizationSettings(parsed.localization) }
    }
  } catch {
    snapshot = { ...snapshot, writable: false, error: "read_failed" }
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    saveLocalization(localization: CodevalancheDesktopLocalizationSettings) {
      const next = normalizeCodevalancheDesktopLocalizationSettings(localization)
      let saved = false
      try {
        storage.setItem(VIEWER_LOCALIZATION_KEY, JSON.stringify({ version: 1, localization: next }))
        snapshot = { localization: next, writable: true, saving: false, error: null }
        saved = true
      } catch {
        snapshot = { ...snapshot, writable: false, error: "save_failed" }
      }
      for (const listener of listeners) listener()
      return saved
    },
  }
}
