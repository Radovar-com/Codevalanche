/**
 * F06: a link to a request (a notification, a row, another window's list) whose card is not in its conversation.
 * The conversation stays open as the request's history and says that it closed, never the next request of the
 * same agent. Kept for this window only: it answers one click.
 */
export type FollowedRequest = { workspaceId: string; conversationId: string; ref: string
  /** The person did something else while the link looked for its card. */
  moved?: boolean }
let missing: FollowedRequest | null = null
const listeners = new Set<() => void>()

export function setCodevalancheStudioMissingRequest(next: FollowedRequest | null): void {
  if (missing === next) return
  missing = next
  for (const listener of [...listeners]) listener()
}
export const readCodevalancheStudioMissingRequest = () => missing
export function subscribeCodevalancheStudioMissingRequest(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
