import { useSyncExternalStore } from "react"
import { getCodevalancheSessionServerSnapshot, getCodevalancheSessionSnapshot, subscribeToCodevalancheSession } from "../codevalanche/session/codevalancheSessionStore.ts"
import type { CodevalancheSession } from "../codevalanche/session/useCodevalancheSession.ts"

const BROWSER_SETTINGS_SESSION = { session: null, isLoading: false } as const
const getBrowserSettingsSession = () => BROWSER_SETTINGS_SESSION
const subscribeBrowserSettingsSession = () => () => {}

/** Browser settings do not own the native account lifecycle or its background reads. */
export function useCodevalancheSettingsPanelSession(browser: boolean): { session: CodevalancheSession | null; isLoading: boolean } {
  return useSyncExternalStore<{ session: CodevalancheSession | null; isLoading: boolean }>(
    browser ? subscribeBrowserSettingsSession : subscribeToCodevalancheSession,
    browser ? getBrowserSettingsSession : getCodevalancheSessionSnapshot,
    browser ? getBrowserSettingsSession : getCodevalancheSessionServerSnapshot,
  )
}
