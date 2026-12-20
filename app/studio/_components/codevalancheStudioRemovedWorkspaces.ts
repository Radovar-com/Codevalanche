/**
 * Bug 9 (Maintainer, 5 Dec 2026, 1.1.78.2): he deleted a project, refreshed, and it
 * was back in Projects until a later read dropped it. A list read that started
 * before the delete (the boot read ahead, a refresh, another window) answered
 * after it and put the project back.
 *
 * A project deleted here is remembered in `localStorage`, which every window
 * of this profile shares and which survives a refresh, and every list of
 * projects leaves it out, whatever answer it holds. Project ids are never
 * reused, so remembering one never hides a different project. The server's
 * removal marker keeps it out of every later answer.
 */
import { useMemo, useSyncExternalStore } from "react"

const CODEVALANCHE_STUDIO_REMOVED_WORKSPACES_STORAGE_KEY = "codevalanche-studio:removed-workspaces:v1"
const CHANGE_EVENT = "codevalanche:removed-workspaces-changed"
/** The newest ids only: older ones are long out of every answer still in flight. */
const KEPT = 200

/** Ids this window knows when storage refuses the write. */
const memory = new Set<string>()
let cache: { raw: string | null; known: number; ids: ReadonlySet<string> } = { raw: null, known: 0, ids: new Set() }

function readRaw(): string | null {
  if (typeof window === "undefined") return null
  try { return window.localStorage.getItem(CODEVALANCHE_STUDIO_REMOVED_WORKSPACES_STORAGE_KEY) } catch { return null }
}

function parse(raw: string | null): string[] {
  try {
    const value: unknown = raw ? JSON.parse(raw) : []
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string" && id.length > 0) : []
  } catch {
    return []
  }
}

/** This profile's deleted projects, as of now (another window may have added one). */
function readCodevalancheStudioRemovedWorkspaces(): ReadonlySet<string> {
  const raw = readRaw()
  if (raw !== cache.raw || memory.size !== cache.known) cache = { raw, known: memory.size, ids: new Set([...memory, ...parse(raw)]) }
  return cache.ids
}

export function rememberCodevalancheStudioRemovedWorkspace(workspaceId: string): void {
  if (typeof window === "undefined" || !workspaceId) return
  const ids = parse(readRaw()).filter((id) => id !== workspaceId)
  ids.push(workspaceId)
  try {
    window.localStorage.setItem(CODEVALANCHE_STUDIO_REMOVED_WORKSPACES_STORAGE_KEY, JSON.stringify(ids.slice(-KEPT)))
  } catch {
    // Storage refused the write: this window still leaves it out.
    memory.add(workspaceId)
  }
  window.dispatchEvent(new Event(CHANGE_EVENT))
}

export function isCodevalancheStudioWorkspaceRemoved(workspaceId: string): boolean {
  return readCodevalancheStudioRemovedWorkspaces().has(workspaceId)
}

/** The list without the projects deleted here; the same array when none of them is in it. */
export function withoutCodevalancheStudioRemovedWorkspaces<L extends readonly { id: string }[]>(workspaces: L): L {
  const removed = readCodevalancheStudioRemovedWorkspaces()
  if (removed.size === 0 || !workspaces.some((workspace) => removed.has(workspace.id))) return workspaces
  return workspaces.filter((workspace) => !removed.has(workspace.id)) as unknown as L
}

/** This window's deletes and another window's (the `storage` event). */
export function subscribeCodevalancheStudioRemovedWorkspaces(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {}
  const onStorage = (event: StorageEvent) => {
    if (event.key === CODEVALANCHE_STUDIO_REMOVED_WORKSPACES_STORAGE_KEY) listener()
  }
  window.addEventListener(CHANGE_EVENT, listener)
  window.addEventListener("storage", onStorage)
  return () => { window.removeEventListener(CHANGE_EVENT, listener); window.removeEventListener("storage", onStorage) }
}

const NONE: ReadonlySet<string> = new Set()

/** The sidebar, the project picker and the tab bar: a project deleted in any window leaves at once. */
export function useCodevalancheStudioVisibleWorkspaces<T extends { id: string }>(workspaces: T[]): T[] {
  const removed = useSyncExternalStore(subscribeCodevalancheStudioRemovedWorkspaces, readCodevalancheStudioRemovedWorkspaces, () => NONE)
  return useMemo(() => removed.size === 0 ? workspaces : withoutCodevalancheStudioRemovedWorkspaces(workspaces), [removed, workspaces])
}
