import { useCallback, useSyncExternalStore } from "react"
import { announceCodevalancheDurableRendererPreference } from "../../../lib/ui/codevalancheDurableRendererPreferenceEvents.ts"

/**
 * How a project's left bar lists its tasks (Maintainer, 13 Nov 2026): grouped by status or one flat list in a
 * fixed order, newest first, where rows never move when a status changes. Since 14 Nov 2026 (SPEC-DECISIONS §2)
 * the flat list is the default and both choices are stored, so a saved choice always wins over the default.
 * Remembered per project like the folded groups: this window's `localStorage`, mirrored to the durable
 * renderer preferences. Older data only ever stored "flat", which still reads the same.
 */
export type ProjectSidebarView = "grouped" | "flat"
export const CODEVALANCHE_STUDIO_SIDEBAR_VIEW_KEY = "codevalanche-studio:sidebar-task-view:v1"
const CHANGE_EVENT = "codevalanche-studio:sidebar-task-view-changed"
type StorageLike = Pick<Storage, "getItem" | "setItem">
const windowStorage = (): StorageLike | null => { try { return typeof window === "undefined" ? null : window.localStorage } catch { return null } }

/** workspace id → the saved choice. */
export const CODEVALANCHE_STUDIO_SIDEBAR_VIEW_DEFAULT: ProjectSidebarView = "flat"
export function readCodevalancheStudioSidebarViews(storage: StorageLike | null = windowStorage()): Record<string, ProjectSidebarView> {
  let parsed: unknown
  try { parsed = JSON.parse(storage?.getItem(CODEVALANCHE_STUDIO_SIDEBAR_VIEW_KEY) ?? "{}") } catch { return {} }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
  const out: Record<string, ProjectSidebarView> = {}
  for (const [workspaceId, view] of Object.entries(parsed)) if (workspaceId && (view === "flat" || view === "grouped")) out[workspaceId] = view
  return out
}

export function writeCodevalancheStudioSidebarView(workspaceId: string, view: ProjectSidebarView, storage: StorageLike | null = windowStorage()): boolean {
  if (!workspaceId || !storage) return false
  const all = readCodevalancheStudioSidebarViews(storage)
  all[workspaceId] = view
  const serialized = JSON.stringify(all)
  try { storage.setItem(CODEVALANCHE_STUDIO_SIDEBAR_VIEW_KEY, serialized) } catch { return false }
  announceCodevalancheDurableRendererPreference(CODEVALANCHE_STUDIO_SIDEBAR_VIEW_KEY, serialized)
  try { if (typeof window !== "undefined") window.dispatchEvent(new Event(CHANGE_EVENT)) } catch { /* no window */ }
  return true
}

function subscribe(onChange: () => void): () => void {
  if (typeof window === "undefined") return () => {}
  const storage = (event: StorageEvent) => { if (event.key === CODEVALANCHE_STUDIO_SIDEBAR_VIEW_KEY) onChange() }
  window.addEventListener(CHANGE_EVENT, onChange); window.addEventListener("storage", storage)
  return () => { window.removeEventListener(CHANGE_EVENT, onChange); window.removeEventListener("storage", storage) }
}
const snapshot = () => { try { return windowStorage()?.getItem(CODEVALANCHE_STUDIO_SIDEBAR_VIEW_KEY) ?? "{}" } catch { return "{}" } }

/** One project's view and the setter that remembers it. */
export function useCodevalancheStudioProjectSidebarView(workspaceId: string) {
  const raw = useSyncExternalStore(subscribe, snapshot, () => "{}")
  const view: ProjectSidebarView = readCodevalancheStudioSidebarViews({ getItem: () => raw, setItem: () => {} })[workspaceId] ?? CODEVALANCHE_STUDIO_SIDEBAR_VIEW_DEFAULT
  const setView = useCallback((next: ProjectSidebarView) => { writeCodevalancheStudioSidebarView(workspaceId, next) }, [workspaceId])
  return { view, setView }
}

/** The flat list's fixed order: newest first by creation time; status never takes part. */
export function orderProjectSidebarFlat<C extends { item: string; createdAt?: string | null }>(cards: readonly C[]): C[] {
  return [...cards].sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? "") || a.item.localeCompare(b.item))
}
