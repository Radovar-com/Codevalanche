import { announceCodevalancheDurableRendererPreference } from "../../../lib/ui/codevalancheDurableRendererPreferenceEvents.ts"
import { keepCopy } from "../../../lib/ui/codevalancheRendererRowsForWrite.ts"

const CODEVALANCHE_STUDIO_PROJECT_PINS_STORAGE_KEY = "codevalanche-studio:pinned-projects:v1"

export function readCodevalancheStudioProjectPins(): Record<string, true> {
  if (typeof window === "undefined") return {}
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(CODEVALANCHE_STUDIO_PROJECT_PINS_STORAGE_KEY) ?? "[]")
    if (!Array.isArray(parsed)) return {}
    return Object.fromEntries(parsed.filter((id): id is string => typeof id === "string" && id.length > 0).map(id => [id, true as const]))
  } catch { return {} }
}

export function writeCodevalancheStudioProjectPins(pins: Record<string, true>): void {
  if (typeof window === "undefined") return
  const serialized = JSON.stringify(Object.keys(pins))
  keepUnreadablePinsAside(window.localStorage)
  try { window.localStorage.setItem(CODEVALANCHE_STUDIO_PROJECT_PINS_STORAGE_KEY, serialized) } catch { /* Same-boot cache is best effort. */ }
  announceCodevalancheDurableRendererPreference(CODEVALANCHE_STUDIO_PROJECT_PINS_STORAGE_KEY, serialized)
}

/** Shows the pins now, and again when another window or a late read of what the account has saved puts others in the storage. */
export function followCodevalancheStudioProjectPins(show: (pins: Record<string, true>) => void): () => void {
  show(readCodevalancheStudioProjectPins())
  const storage = (event: StorageEvent) => { if (event.key === CODEVALANCHE_STUDIO_PROJECT_PINS_STORAGE_KEY) show(readCodevalancheStudioProjectPins()) }
  window.addEventListener("storage", storage)
  return () => window.removeEventListener("storage", storage)
}

/** Ș6 FINAL-8b: a stored value that is not a list is copied to `<key>:unreadable-<ms>` before it is written over. */
function keepUnreadablePinsAside(storage: Pick<Storage, "getItem" | "setItem">, now = Date.now()): void {
  let raw: string | null
  try { raw = storage.getItem(CODEVALANCHE_STUDIO_PROJECT_PINS_STORAGE_KEY) } catch { return }
  if (raw === null) return
  let list = false
  try { list = Array.isArray(JSON.parse(raw)) } catch { list = false }
  if (!list) keepCopy(storage, `${CODEVALANCHE_STUDIO_PROJECT_PINS_STORAGE_KEY}:unreadable-${now}`, raw)
}
