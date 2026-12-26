import type { CodevalancheWorkspaceConversationSummary } from "../../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { announceCodevalancheDurableRendererPreference } from "../../../../lib/ui/codevalancheDurableRendererPreferenceEvents.ts"
import { codevalancheRendererRowsForWrite } from "../../../../lib/ui/codevalancheRendererRowsForWrite.ts"

/**
 * MENIURI-24n (T1): which chats "Archive project" archived itself, so "Bring
 * back" returns exactly those and leaves chats the person had archived before
 * as they were. The answer is on each chat (`archivedWithProject`). Up to
 * 1.1.90 it was only this list, one value for all projects: it held at most
 * 2 000 chats, and past 32 000 characters it was not kept over a restart. It
 * is read for the projects archived then. An empty list: archived since, the
 * chats say it themselves.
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

type ArchivedChat = Pick<CodevalancheWorkspaceConversationSummary, "id" | "archived" | "deletedAt" | "archivedWithProject"> & {
  archiveRecord?: Pick<NonNullable<CodevalancheWorkspaceConversationSummary["archiveRecord"]>, "archivedAt" | "reason"> | null
}

/**
 * The chats "Bring back" returns. When an older version's list is missing or
 * was cut, the archive's own time answers: an archived project has no chats
 * left to archive by hand, so what was archived from that moment on went with
 * the project. An automatic archive never did.
 */
export function codevalancheStudioChatsArchivedWithProject<Chat extends ArchivedChat>(chats: readonly Chat[], older: {
  remembered: readonly string[] | undefined
  projectArchivedAt: number | undefined
}): Chat[] {
  const remembered = new Set(older.remembered)
  const listIsWhole = older.remembered !== undefined && older.remembered.length < MAX_CHATS_PER_PROJECT
  const since = listIsWhole ? undefined : older.projectArchivedAt
  return chats.filter(chat => {
    if (!chat.archived || chat.deletedAt) return false
    if (chat.archivedWithProject !== undefined || remembered.has(chat.id)) return true
    return since !== undefined && chat.archiveRecord?.reason === "manual" && Date.parse(chat.archiveRecord.archivedAt) >= since
  })
}

/** Records (a list, also an empty one) or forgets (`null`) one project's archived chats; `false` when it was not kept. */
export function writeCodevalancheStudioArchivedProjectChats(workspaceId: string, conversationIds: readonly string[] | null, storage: StorageLike | null = windowStorage()): boolean {
  if (!workspaceId || !storage) return false
  const next = codevalancheRendererRowsForWrite(storage, CODEVALANCHE_STUDIO_ARCHIVED_PROJECT_CHATS_STORAGE_KEY)
  if (conversationIds) next[workspaceId] = [...new Set(conversationIds)].slice(0, MAX_CHATS_PER_PROJECT)
  else delete next[workspaceId]
  const serialized = JSON.stringify(next)
  try {
    storage.setItem(CODEVALANCHE_STUDIO_ARCHIVED_PROJECT_CHATS_STORAGE_KEY, serialized)
    if (storage.getItem(CODEVALANCHE_STUDIO_ARCHIVED_PROJECT_CHATS_STORAGE_KEY) !== serialized) return false
  } catch { return false }
  announceCodevalancheDurableRendererPreference(CODEVALANCHE_STUDIO_ARCHIVED_PROJECT_CHATS_STORAGE_KEY, serialized)
  return true
}
