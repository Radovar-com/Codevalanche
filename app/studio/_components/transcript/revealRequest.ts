/**
 * "Open the window far enough to show this message."
 *
 * The two halves of this problem sit in different components. The scroll
 * controller knows which MESSAGE the reader was on — it measured and saved it —
 * but it does not know the turn list, so it cannot say which index that is. The
 * transcript panel owns both the turn list and the visible window, but it does
 * not know when a restore is being attempted. Threading either through the other
 * would mean widening a props wall that is already very wide.
 *
 * So the request travels as a named event, the same way the workspace-files
 * change already does in this codebase. It carries the conversation key, so a
 * request raised for the thread the reader just left is ignored by the panel
 * rather than opening someone else's history.
 *
 * Deliberately not a DOM event: it must work in the node fossils, and it must not
 * be observable or forgeable from page content.
 */

type TranscriptRevealTarget = {
  conversationKey: string
  messageId: string
}

export type CodevalancheTranscriptRevealRequest = TranscriptRevealTarget & (
  | { intent?: undefined }
  | { intent: "release-search" }
  | { intent: "search"; workspaceId: string; isCurrent?: () => boolean; onLanded?: () => void }
)

export type CodevalancheTranscriptSearchRequest = Extract<CodevalancheTranscriptRevealRequest, { intent: "search" }>
type Listener = (request: CodevalancheTranscriptRevealRequest) => void

const listeners = new Set<Listener>()
const pendingSearches = new Set<CodevalancheTranscriptSearchRequest>()

export function subscribeCodevalancheTranscriptRevealRequests(listener: Listener, replaySearch = false): () => void {
  listeners.add(listener)
  if (replaySearch) {
    for (const request of pendingSearches) if (request.isCurrent?.() !== false) listener(request)
  }
  return () => { listeners.delete(listener) }
}

export function holdCodevalancheTranscriptSearchRequest(request: CodevalancheTranscriptSearchRequest): () => void {
  pendingSearches.add(request)
  publishCodevalancheTranscriptRevealRequest(request)
  return () => { pendingSearches.delete(request) }
}

export function readCodevalancheTranscriptSearchRequest(workspaceId: string, conversationId: string) {
  for (const request of pendingSearches) {
    if (request.workspaceId === workspaceId && request.conversationKey === conversationId && request.isCurrent?.() !== false) return request
  }
  return null
}

export function publishCodevalancheTranscriptRevealRequest(
  request: CodevalancheTranscriptRevealRequest,
): void {
  // A snapshot, so a listener that unsubscribes during delivery cannot change the
  // set being iterated; and each listener is isolated, because one transcript
  // pane throwing must not stop another from restoring its own position.
  for (const listener of [...listeners]) {
    try {
      listener(request)
    } catch {
      // Nothing to recover: a listener that cannot handle a reveal simply does
      // not move, which is the same as not having asked.
    }
  }
}
