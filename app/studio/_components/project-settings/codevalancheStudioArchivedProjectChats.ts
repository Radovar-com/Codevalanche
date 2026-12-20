import { announceCodevalancheDurableRendererPreference } from "../../../../lib/ui/codevalancheDurableRendererPreferenceEvents.ts"
import { codevalancheRendererRowsForWrite } from "../../../../lib/ui/codevalancheRendererRowsForWrite.ts"

/**
 * MENIURI-24n (T1): the chats "Archive project" archived itself, per project,
 * so "Bring back" returns exactly those and leaves chats the person had
 * archived before as they were. A separate key: `archived-projects:v1` keeps
 * its `workspace id -> when` shape. A project archived by an older version has
 * no entry here and comes back with its chats still archived, as before.
 */
const CODEVALANCHE_STUDIO_ARCHIVED_PROJECT_CHATS_STORAGE_KEY = "codevalanche-studio:archived-project-chats:v1"
const MAX_CHATS_PER_PROJECT = 2_000

type StorageLike = Pick<Storage, "getItem" | "setItem">

function windowStorage(): StorageLike | null {
  try { return typeof window === "undefined" ? null : window.localStorage } catch { return null }
}

/** workspace id → the conversation ids the project's archive archived. */
export function readCodevalancheStudioArchivedProjectChats(storage: StorageLike | null = windowStorage()): Record<string, string[]> {
  let parsed: unknown
  try { parsed = JSON.parse(storage?.getItem(CODEVALANCHE_STUDIO_ARCHIVED_PROJECT_CHATS_STORAGE_KEY) ?? "{}") } catch { return {} }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
  const out: Record<string, string[]> = {}
  for (const [workspaceId, ids] of Object.entries(parsed)) {
    if (!workspaceId || !Array.isArray(ids)) continue
    out[workspaceId] = ids.filter((id): id is string => typeof id === "string" && id.length > 0).slice(0, MAX_CHATS_PER_PROJECT)
  }
  return out
}

/** Records (a list) or forgets (`null`) one project's archived chats; `false` when it was not kept. */
export function writeCodevalancheStudioArchivedProjectChats(workspaceId: string, conversationIds: readonly string[] | null, storage: StorageLike | null = windowStorage()): boolean {
  if (!workspaceId || !storage) return false
  const next = codevalancheRendererRowsForWrite(storage, CODEVALANCHE_STUDIO_ARCHIVED_PROJECT_CHATS_STORAGE_KEY)
  if (conversationIds && conversationIds.length > 0) next[workspaceId] = [...new Set(conversationIds)].slice(0, MAX_CHATS_PER_PROJECT)
  else delete next[workspaceId]
  const serialized = JSON.stringify(next)
  try {
    storage.setItem(CODEVALANCHE_STUDIO_ARCHIVED_PROJECT_CHATS_STORAGE_KEY, serialized)
    if (storage.getItem(CODEVALANCHE_STUDIO_ARCHIVED_PROJECT_CHATS_STORAGE_KEY) !== serialized) return false
  } catch { return false }
  announceCodevalancheDurableRendererPreference(CODEVALANCHE_STUDIO_ARCHIVED_PROJECT_CHATS_STORAGE_KEY, serialized)
  return true
}
