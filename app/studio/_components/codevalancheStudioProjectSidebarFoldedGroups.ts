import { useCallback, useSyncExternalStore } from "react"
import { announceCodevalancheDurableRendererPreference } from "../../../lib/ui/codevalancheDurableRendererPreferenceEvents.ts"
import { PROJECT_SIDEBAR_GROUPS, type ProjectSidebarGroupId } from "./codevalancheStudioProjectSidebarGroupsModel.ts"

/**
 * The groups the person folded in a project's left bar (SPEC-BARA-STANGA:
 * "Remembered"). Kept like the archived projects: this window's
 * `localStorage`, mirrored to the durable renderer preferences.
 */
const CODEVALANCHE_STUDIO_SIDEBAR_FOLDED_GROUPS_KEY = "codevalanche-studio:sidebar-folded-groups:v1"
const CHANGE_EVENT = "codevalanche-studio:sidebar-folded-groups-changed"
type StorageLike = Pick<Storage, "getItem" | "setItem">
const windowStorage = (): StorageLike | null => { try { return typeof window === "undefined" ? null : window.localStorage } catch { return null } }

/** workspace id → the folded groups. */
function readCodevalancheStudioSidebarFoldedGroups(storage: StorageLike | null = windowStorage()): Record<string, ProjectSidebarGroupId[]> {
  let parsed: unknown
  try { parsed = JSON.parse(storage?.getItem(CODEVALANCHE_STUDIO_SIDEBAR_FOLDED_GROUPS_KEY) ?? "{}") } catch { return {} }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
  const out: Record<string, ProjectSidebarGroupId[]> = {}
  for (const [workspaceId, groups] of Object.entries(parsed)) {
    if (!workspaceId || !Array.isArray(groups)) continue
    const known = PROJECT_SIDEBAR_GROUPS.filter(group => groups.includes(group))
    if (known.length) out[workspaceId] = known
  }
  return out
}

function writeCodevalancheStudioSidebarGroupFolded(workspaceId: string, group: ProjectSidebarGroupId, folded: boolean, storage: StorageLike | null = windowStorage()): boolean {
  if (!workspaceId || !storage) return false
  const all = readCodevalancheStudioSidebarFoldedGroups(storage)
  const next = new Set(all[workspaceId] ?? [])
  if (folded) next.add(group); else next.delete(group)
  if (next.size) all[workspaceId] = PROJECT_SIDEBAR_GROUPS.filter(id => next.has(id)); else delete all[workspaceId]
  const serialized = JSON.stringify(all)
  try { storage.setItem(CODEVALANCHE_STUDIO_SIDEBAR_FOLDED_GROUPS_KEY, serialized) } catch { return false }
  announceCodevalancheDurableRendererPreference(CODEVALANCHE_STUDIO_SIDEBAR_FOLDED_GROUPS_KEY, serialized)
  try { if (typeof window !== "undefined") window.dispatchEvent(new Event(CHANGE_EVENT)) } catch { /* no window */ }
  return true
}

function subscribe(onChange: () => void): () => void {
  if (typeof window === "undefined") return () => {}
  const storage = (event: StorageEvent) => { if (event.key === CODEVALANCHE_STUDIO_SIDEBAR_FOLDED_GROUPS_KEY) onChange() }
  window.addEventListener(CHANGE_EVENT, onChange); window.addEventListener("storage", storage)
  return () => { window.removeEventListener(CHANGE_EVENT, onChange); window.removeEventListener("storage", storage) }
}
const snapshot = () => { try { return windowStorage()?.getItem(CODEVALANCHE_STUDIO_SIDEBAR_FOLDED_GROUPS_KEY) ?? "{}" } catch { return "{}" } }

/** The folded groups of one project, and the toggle that remembers them. */
export function useCodevalancheStudioSidebarFoldedGroups(workspaceId: string) {
  const raw = useSyncExternalStore(subscribe, snapshot, () => "{}")
  let parsed: Record<string, ProjectSidebarGroupId[]> = {}
  try { parsed = readCodevalancheStudioSidebarFoldedGroups({ getItem: () => raw, setItem: () => {} }) } catch { /* empty */ }
  const folded = new Set(parsed[workspaceId] ?? [])
  const toggle = useCallback((group: ProjectSidebarGroupId) => {
    writeCodevalancheStudioSidebarGroupFolded(workspaceId, group, !readCodevalancheStudioSidebarFoldedGroups()[workspaceId]?.includes(group))
  }, [workspaceId])
  return { folded, toggle }
}
