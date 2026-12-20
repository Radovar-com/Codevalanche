/**
 * "A RUN STARTED" AND "A RUN ENDED", AS THE CONVERSATION'S RUN STREAM SHOWED
 * THEM (lot E, E2 — decision 8).
 *
 * Owned runs and watched runs both hand every stream event to the run steps
 * store (`acceptCodevalancheAgentRunStepsLiveEvent`), which already notices the
 * moment a conversation's live run changes or settles. It publishes that moment
 * here — once per run start and once per run end, never once per event — for
 * whoever keeps state a run changes. The queue view is the first: when a run
 * ends the server settles its claim and starts the next queued row, so that is
 * when the queue is read, not on a timer.
 *
 * Dependency-free on purpose: the queue client imports it, and node tests
 * import the queue client without the repository's `@/` resolution.
 */

export type AgentChatRunBoundary = {
  /** `${workspaceId}:${conversationId}` — the chat container's conversation key. */
  readonly conversationKey: string
  readonly runId: string
  /** False when the run was first seen, true when it settled (finished, failed or cancelled). */
  readonly settled: boolean
}

type AgentChatRunBoundaryListener = (boundary: AgentChatRunBoundary) => void

const listenersByConversation = new Map<string, Set<AgentChatRunBoundaryListener>>()

export function publishAgentChatRunBoundary(boundary: AgentChatRunBoundary): void {
  for (const listener of [...(listenersByConversation.get(boundary.conversationKey) ?? [])]) {
    try {
      listener(boundary)
    } catch {
      // One listener failing never keeps a boundary from the others.
    }
  }
}

export function subscribeAgentChatRunBoundary(
  conversationKey: string,
  listener: AgentChatRunBoundaryListener,
): () => void {
  let listeners = listenersByConversation.get(conversationKey)
  if (!listeners) {
    listeners = new Set()
    listenersByConversation.set(conversationKey, listeners)
  }
  listeners.add(listener)
  return () => {
    const current = listenersByConversation.get(conversationKey)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) listenersByConversation.delete(conversationKey)
  }
}
