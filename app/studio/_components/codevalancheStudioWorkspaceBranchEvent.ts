/**
 * The project's checkout moved to another branch here (Commit & PR made its
 * branch, Activity created or switched one). Every reader of the project's
 * branch reads it again. Before this the sidebar card kept "main" for good
 * after Commit & PR had moved the project to its new branch (Sol, 24 Nov
 * 2026): the answer was kept and never read again.
 */
const WORKSPACE_BRANCH_READ_EVENT = "codevalanche:studio-workspace-branch-read"
const generations = new Map<string, number>()

/** How many times this project's branch was asked to be read again; a kept answer from an older generation is stale. */
export function codevalancheWorkspaceBranchGeneration(workspaceId: string): number {
  return generations.get(workspaceId) ?? 0
}

export function requestCodevalancheWorkspaceBranchRead(workspaceId: string): void {
  generations.set(workspaceId, codevalancheWorkspaceBranchGeneration(workspaceId) + 1)
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(WORKSPACE_BRANCH_READ_EVENT, { detail: { workspaceId } }))
}

/** Calls `onRead` when the project's branch should be read again; returns the unsubscribe. */
export function subscribeCodevalancheWorkspaceBranchRead(workspaceId: string, onRead: () => void): () => void {
  if (typeof window === "undefined") return () => {}
  const listener = (event: Event) => { if ((event as CustomEvent<{ workspaceId?: string }>).detail?.workspaceId === workspaceId) onRead() }
  window.addEventListener(WORKSPACE_BRANCH_READ_EVENT, listener)
  return () => window.removeEventListener(WORKSPACE_BRANCH_READ_EVENT, listener)
}
