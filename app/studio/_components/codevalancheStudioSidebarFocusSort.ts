import { announceCodevalancheDurableRendererPreference } from "../../../lib/ui/codevalancheDurableRendererPreferenceEvents.ts"

/**
 * The order chosen in a left-bar list ("Filter & sort"), one entry per project and one for the tasks without a
 * project. Kept in this window's `localStorage` and mirrored to the durable renderer preferences: every boot has a
 * new origin, so the order was forgotten at each restart.
 */
export type FocusOptions = { sort: "updated" | "created" | "name"; direction: "asc" | "desc"; metadata: boolean }
const STORAGE_KEY = "codevalanche-studio:sidebar-task-sort:v1"
/** The lists remembered at most; the one changed longest ago leaves first. */
const LISTS_MAX = 200

/** Tolerant: an entry that cannot be read is that list's default. */
export function readCodevalancheStudioSidebarFocusSort(): Record<string, FocusOptions> {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}")
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    return Object.fromEntries(Object.entries(parsed).filter(([scope, saved]) => scope && saved && typeof saved === "object"
      && ["updated", "created", "name"].includes(saved.sort) && ["asc", "desc"].includes(saved.direction) && typeof saved.metadata === "boolean"))
  } catch { return {} }
}

export function writeCodevalancheStudioSidebarFocusSort(scope: string, options: FocusOptions): void {
  const { [scope]: _, ...others } = readCodevalancheStudioSidebarFocusSort()
  const serialized = JSON.stringify(Object.fromEntries([...Object.entries(others).slice(1 - LISTS_MAX), [scope, options]]))
  try { window.localStorage.setItem(STORAGE_KEY, serialized) } catch { return }
  announceCodevalancheDurableRendererPreference(STORAGE_KEY, serialized)
}
