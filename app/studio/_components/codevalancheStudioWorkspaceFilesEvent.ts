/**
 * "The project's files changed" — announced, not inferred (Lot 3, step 4).
 *
 * The shell reads the file tree once per request identity, so a render alone no
 * longer causes a re-read. The operations that really do change the tree — an
 * editor save, a create/rename/delete, a snapshot restore — say so here, and
 * the shell turns that into a new identity and one fresh read. They keep their
 * own `router.refresh()` for everything else the server payload carries.
 */
const CODEVALANCHE_STUDIO_WORKSPACE_FILES_CHANGED_EVENT = "codevalanche:studio-workspace-files-changed"

export function dispatchCodevalancheStudioWorkspaceFilesChanged(workspaceId?: string | null): void {
  if (typeof window === "undefined") return
  window.dispatchEvent(new CustomEvent(CODEVALANCHE_STUDIO_WORKSPACE_FILES_CHANGED_EVENT, {
    detail: { workspaceId: workspaceId ?? null },
  }))
}

export function subscribeCodevalancheStudioWorkspaceFilesChanged(
  handler: (workspaceId: string | null) => void,
): () => void {
  if (typeof window === "undefined") return () => {}
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<{ workspaceId?: string | null }>).detail
    handler(detail?.workspaceId ?? null)
  }
  window.addEventListener(CODEVALANCHE_STUDIO_WORKSPACE_FILES_CHANGED_EVENT, listener)
  return () => window.removeEventListener(CODEVALANCHE_STUDIO_WORKSPACE_FILES_CHANGED_EVENT, listener)
}

// A later answer can seal a crashed turn without changing any workspace file.
type PersistedJournalTurn = { workspaceId: string; conversationId: string; runId: string }
const journalListeners = new Set<(turn: PersistedJournalTurn) => void>()

export function announcePersistedTurn(turn: PersistedJournalTurn) {
  for (const listener of journalListeners) listener(turn)
}

export function subscribeToPersistedTurns(listener: (turn: PersistedJournalTurn) => void) {
  journalListeners.add(listener)
  return () => { journalListeners.delete(listener) }
}
