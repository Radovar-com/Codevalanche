import { UNSUPPORTED_SETTINGS_SCHEMA } from "../codevalancheDesktopSettingsFileState.ts"
import { SETTINGS_JSON_INVALID } from "../../generated/contracts/wire-constants/wire-constants.ts"
import type { CodevalancheDesktopSettingsLoadState } from "../codevalancheDesktopSettingsLoader.ts"

type SettingsRead = { readonly loadState?: CodevalancheDesktopSettingsLoadState | null; readonly error: string | null }
type ReadIssue = "damaged" | "unavailable" | "unsupported"
type Listener = (damaged: boolean) => void

// Keep only the reason, never a document, profile path or technical error.
let observed: ReadIssue | null = null
const listeners = new Set<Listener>()

export function publishSettingsReadIssue(result: SettingsRead): void {
  const next = result.loadState === "invalid_file" ? "damaged"
    : result.loadState !== "read_failed" ? null
    : result.error === UNSUPPORTED_SETTINGS_SCHEMA ? "unsupported" : "unavailable"
  if (observed === next) return
  observed = next
  for (const listener of [...listeners]) listener(next === "damaged")
}

export function subscribeToCodevalancheDesktopSettingsFileDamage(listener: Listener): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function readObservedCodevalancheDesktopSettingsFileDamage(): boolean {
  return observed === "damaged"
}

export function readSettingsReadFailure() {
  return observed === "damaged" ? null : observed
}

// A file held open or only partially written can become readable shortly
// afterwards. Do not retry an unsupported schema or a validation error.
export function mayRetrySettingsFileRead(result: SettingsRead): boolean {
  return (result.loadState === "read_failed" && result.error === "settings_file_read_failed")
    || (result.loadState === "invalid_file" && result.error === SETTINGS_JSON_INVALID)
}

export function waitForSettingsFile(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const timer = setTimeout(finish, 150)
    function finish() {
      clearTimeout(timer)
      signal.removeEventListener("abort", finish)
      resolve()
    }
    signal.addEventListener("abort", finish, { once: true })
  })
}
