import { useState, useSyncExternalStore } from "react"
import { markLocalFallback } from "@/lib/client-runtime/codevalancheLocalFallback.ts"

// The PATCH queue belongs to the conversation. Only its latest choice for this
// account, folder and harness can acknowledge or report this local reminder.
const unfinished = new Map<string, { mode: string; showError: boolean }>()
const listeners = new Set<() => void>()
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
function notify() { for (const listener of listeners) listener() }
function read(key: string | null) {
  if (!key) return null
  const current = unfinished.get(key)
  if (current) return (current.showError ? "!" : "?") + current.mode
  try {
    const mode = window.localStorage.getItem(key)
    return mode ? "!" + mode : null
  } catch { return null }
}

export function useConversationPermissionSave(scope: string | null) {
  const key = scope && "codevalanche-studio:unsaved-permission:v1:" + scope
  const status = useSyncExternalStore(subscribe, () => read(key), () => null)
  // Dismissing a message never acknowledges the write or removes the restriction.
  const [dismissed, setDismissed] = useState<string | null>(null)
  const dismissPermissionSaveError = key && status?.startsWith("!") && dismissed !== key
    ? () => setDismissed(key) : undefined

  function track(mode: string, write: Promise<void>) {
    if (!key) return
    setDismissed(null)
    const attempt = { mode, showError: dismissed !== key && read(key) === "!" + mode }
    unfinished.set(key, attempt)
    // Remember the restriction before the asynchronous write, including a
    // renderer closed before it answers. Memory covers unavailable storage.
    try { window.localStorage.setItem(key, mode) } catch { markLocalFallback("draft.permission") }
    notify()
    void write.then(() => {
      if (unfinished.get(key) !== attempt) return
      unfinished.delete(key)
      try {
        if (window.localStorage.getItem(key) === mode) window.localStorage.removeItem(key)
      } catch { markLocalFallback("draft.permission") }
      notify()
    }, () => {
      if (unfinished.get(key) !== attempt) return
      attempt.showError = true
      notify()
    })
  }
  return { unconfirmed: status?.slice(1), track, dismissPermissionSaveError }
}
