import { getCodevalancheSessionSnapshot, subscribeToCodevalancheSession } from "../../../../lib/codevalanche/session/codevalancheSessionStore.ts"
import { buildCodevalancheDesktopSettingsProfileKey } from "../../../../lib/desktop/settings/index.ts"

let observing = false
let notify: (scope: string | null) => void = () => undefined
/** Follows the existing session owner even after Settings closes; never starts another auth manager. */
export function observeAiConnectionsProfile(scope: string | null, onChange: (scope: string | null) => void): boolean {
  if (typeof window === "undefined") return true
  const current = buildCodevalancheDesktopSettingsProfileKey(getCodevalancheSessionSnapshot().session)
  if (current !== scope) return false
  notify = onChange
  // The Settings parent and this observer must describe the same resolved session.
  if (!observing && scope && current === scope) {
    observing = true
    subscribeToCodevalancheSession(() => notify(buildCodevalancheDesktopSettingsProfileKey(getCodevalancheSessionSnapshot().session)))
  }
  return true
}
