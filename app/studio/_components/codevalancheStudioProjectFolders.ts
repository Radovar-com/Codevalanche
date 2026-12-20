import { announceCodevalancheDurableRendererPreference } from "../../../lib/ui/codevalancheDurableRendererPreferenceEvents.ts"
import { codevalancheRendererRowsForWrite } from "../../../lib/ui/codevalancheRendererRowsForWrite.ts"
import type { CodevalancheComposerExecutionContext } from "../../../lib/codevalanche/workspace/workspaceExecutionContext.ts"

/**
 * The project's other folders (the New project window, owner, 9 Nov 2026): every conversation of the project that has
 * not chosen folders of its own gets them beside the project folder, the Coordinator's included, and its agents take
 * them from the Coordinator. Kept like the project icons: this window's `localStorage`, mirrored to the durable
 * renderer preferences so a restart keeps them. A project with no entry is exactly what it was.
 */
export const CODEVALANCHE_STUDIO_PROJECT_FOLDERS_STORAGE_KEY = "codevalanche-studio:project-folders:v1"
/** The New project window offers at most this many folders besides the main one. */
const CODEVALANCHE_STUDIO_PROJECT_FOLDERS_MAX = 32

type StorageLike = Pick<Storage, "getItem" | "setItem">

function windowStorage(): StorageLike | null {
  try { return typeof window === "undefined" ? null : window.localStorage } catch { return null }
}

function folderList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  const folders = [...new Set(value.filter((folder): folder is string => typeof folder === "string").map(folder => folder.trim()).filter(Boolean))]
  return folders.slice(0, CODEVALANCHE_STUDIO_PROJECT_FOLDERS_MAX)
}

function readAll(storage: StorageLike | null): Record<string, string[]> {
  let parsed: unknown
  try { parsed = JSON.parse(storage?.getItem(CODEVALANCHE_STUDIO_PROJECT_FOLDERS_STORAGE_KEY) ?? "{}") } catch { return {} }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
  const out: Record<string, string[]> = {}
  for (const [workspaceId, value] of Object.entries(parsed)) {
    const folders = folderList(value)
    if (workspaceId && folders?.length) out[workspaceId] = folders
  }
  return out
}

export function readCodevalancheStudioProjectFolders(workspaceId: string | null | undefined, storage: StorageLike | null = windowStorage()): string[] {
  return workspaceId ? readAll(storage)[workspaceId] ?? [] : []
}

/** Saves the project's folders and reads them back: `false` when they were not kept. */
export function writeCodevalancheStudioProjectFolders(workspaceId: string, folders: readonly string[], storage: StorageLike | null = windowStorage()): boolean {
  if (!workspaceId || !storage) return false
  const next = codevalancheRendererRowsForWrite(storage, CODEVALANCHE_STUDIO_PROJECT_FOLDERS_STORAGE_KEY), list = folderList(folders) ?? []
  if (list.length) next[workspaceId] = list
  else delete next[workspaceId]
  const serialized = JSON.stringify(next)
  try {
    storage.setItem(CODEVALANCHE_STUDIO_PROJECT_FOLDERS_STORAGE_KEY, serialized)
    if (storage.getItem(CODEVALANCHE_STUDIO_PROJECT_FOLDERS_STORAGE_KEY) !== serialized) return false
  } catch { return false }
  announceCodevalancheDurableRendererPreference(CODEVALANCHE_STUDIO_PROJECT_FOLDERS_STORAGE_KEY, serialized)
  return true
}

/**
 * A conversation's folders: its own when it chose any (even none), else the project's. `undefined` stays `undefined`
 * in a project without folders, so every other project reads exactly as before.
 */
export function withCodevalancheStudioProjectFolders(
  own: CodevalancheComposerExecutionContext | null | undefined,
  projectFolders: readonly string[],
): CodevalancheComposerExecutionContext | undefined {
  if (own) return own
  return projectFolders.length ? { additionalFolderPaths: [...projectFolders], environment: null } : undefined
}
