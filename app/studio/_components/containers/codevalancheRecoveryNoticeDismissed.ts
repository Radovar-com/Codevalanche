import { announceCodevalancheDurableRendererPreference } from "../../../../lib/ui/codevalancheDurableRendererPreferenceEvents.ts"

/** The cut run whose line the person closed: the saved session still names it at the next start. */
const STORAGE_KEY = "codevalanche-studio:recovery-notice-dismissed"

export function isCodevalancheRecoveryNoticeDismissed(runId: string): boolean {
  try { return window.localStorage.getItem(STORAGE_KEY) === runId } catch { return false }
}

export function rememberCodevalancheRecoveryNoticeDismissed(runId: string): void {
  try { window.localStorage.setItem(STORAGE_KEY, runId) } catch { return }
  announceCodevalancheDurableRendererPreference(STORAGE_KEY, runId)
}
