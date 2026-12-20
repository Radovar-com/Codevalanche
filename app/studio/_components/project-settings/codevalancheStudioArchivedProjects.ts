import { announceCodevalancheDurableRendererPreference } from "../../../../lib/ui/codevalancheDurableRendererPreferenceEvents.ts"
import { codevalancheRendererRowsForWrite } from "../../../../lib/ui/codevalancheRendererRowsForWrite.ts"

/**
 * Archived projects (owner, approved 10 Nov 2026): "Archive project" hides a
 * project from the left bar; Projects › Archived lists it and brings it back.
 * Nothing is deleted. Kept like the project folders and icons: this window's
 * `localStorage`, mirrored to the durable renderer preferences so a restart
 * keeps it. A project with no entry is exactly what it was.
 */
const CODEVALANCHE_STUDIO_ARCHIVED_PROJECTS_STORAGE_KEY = "codevalanche-studio:archived-projects:v1"
const CHANGE_EVENT = "codevalanche-studio:archived-projects-changed"

type StorageLike = Pick<Storage, "getItem" | "setItem">

function windowStorage(): StorageLike | null {
  try { return typeof window === "undefined" ? null : window.localStorage } catch { return null }
}

/** workspace id → when it was archived (ms since 1970). */
export function readCodevalancheStudioArchivedProjects(storage: StorageLike | null = windowStorage()): Record<string, number> {
  let parsed: unknown
  try { parsed = JSON.parse(storage?.getItem(CODEVALANCHE_STUDIO_ARCHIVED_PROJECTS_STORAGE_KEY) ?? "{}") } catch { return {} }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
  const out: Record<string, number> = {}
  for (const [workspaceId, at] of Object.entries(parsed)) if (workspaceId && typeof at === "number" && Number.isFinite(at)) out[workspaceId] = at
  return out
}

/** Archives or brings back one project; `false` when it was not kept. */
export function writeCodevalancheStudioProjectArchived(workspaceId: string, archived: boolean, storage: StorageLike | null = windowStorage(), now = Date.now()): boolean {
  if (!workspaceId || !storage) return false
  const next = codevalancheRendererRowsForWrite(storage, CODEVALANCHE_STUDIO_ARCHIVED_PROJECTS_STORAGE_KEY, now)
  const at = readCodevalancheStudioArchivedProjects(storage)[workspaceId]
  if (archived) next[workspaceId] = at ?? now
  else delete next[workspaceId]
  const serialized = JSON.stringify(next)
  try {
    storage.setItem(CODEVALANCHE_STUDIO_ARCHIVED_PROJECTS_STORAGE_KEY, serialized)
    if (storage.getItem(CODEVALANCHE_STUDIO_ARCHIVED_PROJECTS_STORAGE_KEY) !== serialized) return false
  } catch { return false }
  announceCodevalancheDurableRendererPreference(CODEVALANCHE_STUDIO_ARCHIVED_PROJECTS_STORAGE_KEY, serialized)
  try { if (typeof window !== "undefined") window.dispatchEvent(new Event(CHANGE_EVENT)) } catch { /* no window */ }
  return true
}

/** For `useSyncExternalStore`: the left bar and the Projects board follow archive changes at once. */
export function subscribeCodevalancheStudioArchivedProjects(onChange: () => void): () => void {
  if (typeof window === "undefined") return () => {}
  const storage = (event: StorageEvent) => { if (event.key === CODEVALANCHE_STUDIO_ARCHIVED_PROJECTS_STORAGE_KEY) onChange() }
  window.addEventListener(CHANGE_EVENT, onChange); window.addEventListener("storage", storage)
  return () => { window.removeEventListener(CHANGE_EVENT, onChange); window.removeEventListener("storage", storage) }
}

/** A stable snapshot string for `useSyncExternalStore`. */
export function codevalancheStudioArchivedProjectsSnapshot(): string {
  try { return windowStorage()?.getItem(CODEVALANCHE_STUDIO_ARCHIVED_PROJECTS_STORAGE_KEY) ?? "{}" } catch { return "{}" }
}
