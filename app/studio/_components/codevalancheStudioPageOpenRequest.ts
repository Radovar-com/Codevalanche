import type { WorkspaceArtifact } from "../../../lib/codevalanche/workspace/workspaceArtifactsModel.ts"
import { useSyncExternalStore } from "react"

/**
 * A page chosen on the Pages screen, waiting for its project to be the one on
 * screen: the artifacts pane reads one project at a time. Per window.
 */
type PendingPageOpen = {
  readonly workspaceId: string
  /** null: whichever conversation the project opens on. */
  readonly conversationId: string | null
  readonly target: { readonly pageId: string } | { readonly boardId: string } | { readonly file: WorkspaceArtifact }
  readonly at: number
}

/** A project that took longer than this to open must not surprise the user later. */
const EXPIRES_MS = 30_000

let pending: PendingPageOpen | null = null
const listeners = new Set<() => void>()

function write(next: PendingPageOpen | null) {
  pending = next
  for (const listener of listeners) listener()
}

export const requestCodevalancheStudioPageOpen = (request: Omit<PendingPageOpen, "at">) => write({ ...request, at: Date.now() })

/** The request this conversation answers, once: it is gone after it is taken. */
export function takeCodevalancheStudioPageOpen(workspaceId: string, conversationId: string | null): PendingPageOpen["target"] | null {
  const request = pending
  if (!request) return null
  if (Date.now() - request.at > EXPIRES_MS) { write(null); return null }
  if (request.workspaceId !== workspaceId || (request.conversationId !== null && request.conversationId !== conversationId)) return null
  write(null)
  return request.target
}

export function useCodevalancheStudioPageOpenRequest(): PendingPageOpen | null {
  return useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener) } }, () => pending, () => null)
}
