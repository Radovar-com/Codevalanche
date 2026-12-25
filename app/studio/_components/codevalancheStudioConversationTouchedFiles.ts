/**
 * 1.1.36, bug 13: which files a conversation's agent turns said they changed,
 * as the transcript already shows them under each reply. The transcript
 * publishes them here; the Changes panel reads them to offer "This
 * conversation". In memory only: a conversation the transcript has not shown
 * yet has no entry, and the panel then offers the whole folder alone.
 *
 * Astra 3 Dec 2026, Z9 P2: bounded. Only the most recently shown
 * conversations keep their list; an older one is released and its transcript
 * publishes the list again when it is shown, so reopening rebuilds it.
 */
import { useSyncExternalStore } from "react"

/** How many recently shown conversations keep their list in memory. */
export const CODEVALANCHE_STUDIO_TOUCHED_FILES_RETAINED_CONVERSATIONS = 64

// Insertion order = recency: the first key is the least recently shown.
const touchedByConversation = new Map<string, { readonly paths: readonly string[]; readonly olderRemaining: number }>()
const listeners = new Set<() => void>()

function key(workspaceId: string, conversationId: string): string {
  return `${workspaceId}\u0000${conversationId}`
}

/** The paths named by the conversation's turns, in order, each once. */
export function collectCodevalancheStudioConversationTouchedFiles(entries: readonly unknown[]): string[] {
  const paths = new Set<string>()
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue
    const row = entry as { kind?: unknown; changedPaths?: unknown; changedFiles?: unknown }
    if (row.kind === "user") continue
    for (const path of Array.isArray(row.changedPaths) ? row.changedPaths : []) {
      if (typeof path === "string" && path.trim()) paths.add(path.trim())
    }
    for (const file of Array.isArray(row.changedFiles) ? row.changedFiles : []) {
      const path = typeof file === "string" ? file : (file as { path?: unknown } | null)?.path
      if (typeof path === "string" && path.trim()) paths.add(path.trim())
    }
  }
  return [...paths]
}

/** `olderRemaining`: entries of this conversation that are not loaded yet. */
export function publishCodevalancheStudioConversationTouchedFiles(workspaceId: string, conversationId: string, paths: readonly string[], olderRemaining = 0): void {
  const id = key(workspaceId, conversationId)
  const before = touchedByConversation.get(id)
  touchedByConversation.delete(id)
  if (before && before.olderRemaining === olderRemaining && before.paths.length === paths.length && before.paths.every((path, index) => path === paths[index])) {
    touchedByConversation.set(id, before)
    return
  }
  touchedByConversation.set(id, { paths: [...paths], olderRemaining })
  while (touchedByConversation.size > CODEVALANCHE_STUDIO_TOUCHED_FILES_RETAINED_CONVERSATIONS) {
    const oldest = touchedByConversation.keys().next().value
    if (oldest === undefined) break
    touchedByConversation.delete(oldest)
  }
  for (const listener of listeners) listener()
}

export function readCodevalancheStudioConversationTouchedFiles(workspaceId: string | null, conversationId: string | null | undefined): readonly string[] | null {
  if (!workspaceId || !conversationId) return null
  const paths = touchedByConversation.get(key(workspaceId, conversationId))?.paths
  return paths && paths.length > 0 ? paths : null
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** null: not known for this conversation (the panel shows the whole folder only). */
export function useCodevalancheStudioConversationTouchedFiles(workspaceId: string | null, conversationId: string | null | undefined): readonly string[] | null {
  return useSyncExternalStore(subscribe, () => readCodevalancheStudioConversationTouchedFiles(workspaceId, conversationId), () => null)
}

/** Entries the list above does not cover: files only they name are missing from it. */
export function useCodevalancheStudioConversationTouchedOlderRemaining(workspaceId: string | null, conversationId: string | null | undefined): number {
  const read = () => workspaceId && conversationId ? touchedByConversation.get(key(workspaceId, conversationId))?.olderRemaining ?? 0 : 0
  return useSyncExternalStore(subscribe, read, () => 0)
}
