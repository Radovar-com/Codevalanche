import {
  fetchCodevalancheDesktopSettings,
  type CodevalancheDesktopSettingsClientResult,
} from "@/lib/desktop/settings/codevalancheDesktopSettingsClient"
import { isCodevalancheDesktopCodexRuntimeAuthenticated } from "@/app/studio/_components/codevalancheStudioSettingsCodexHelpers"
import {
  waitForCodevalancheDesktopAuthOperation,
} from "@/app/studio/settings/_components/codevalancheDesktopAuthOperation"

const CODEVALANCHE_DESKTOP_AUTH_POLL_ATTEMPTS = 24
const CODEVALANCHE_DESKTOP_AUTH_POLL_INTERVAL_MS = 5_000

export async function pollCodevalancheDesktopCodexSettingsUntilAuthenticated(): Promise<CodevalancheDesktopSettingsClientResult> {
  let latest = await fetchCodevalancheDesktopSettings()
  if (!latest.ok || !latest.writable || isCodevalancheDesktopCodexRuntimeAuthenticated(latest)) return latest
  for (let attempt = 0; attempt < CODEVALANCHE_DESKTOP_AUTH_POLL_ATTEMPTS; attempt += 1) {
    await waitForCodevalancheDesktopAuthOperation(CODEVALANCHE_DESKTOP_AUTH_POLL_INTERVAL_MS)
    latest = await fetchCodevalancheDesktopSettings()
    if (!latest.ok || !latest.writable || isCodevalancheDesktopCodexRuntimeAuthenticated(latest)) return latest
  }
  return latest
}
