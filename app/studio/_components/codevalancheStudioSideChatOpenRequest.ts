/**
 * A side chat's row in the list opens its conversation with the side chat in
 * the pane beside it (owner, 2 Nov 2026: side chats sit under their
 * conversation, and the pane is the conversation's own). The row navigates to
 * the source conversation; this one pending request tells the shell, once
 * that conversation is on screen, which side chat to show.
 */

export const CODEVALANCHE_STUDIO_SIDE_CHAT_OPEN_REQUESTED_EVENT = "codevalanche:studio-side-chat-open-requested"

export type CodevalancheStudioSideChatOpenRequest = {
  readonly workspaceId: string
  readonly sourceConversationId: string
  readonly sideChatConversationId: string
}

let pending: CodevalancheStudioSideChatOpenRequest | null = null

export function requestCodevalancheStudioSideChatOpen(request: CodevalancheStudioSideChatOpenRequest) {
  pending = request
  if (typeof window !== "undefined") window.dispatchEvent(new Event(CODEVALANCHE_STUDIO_SIDE_CHAT_OPEN_REQUESTED_EVENT))
}

/** The pending request for the conversation on screen, taken (so it is honoured once), or null. */
export function takeCodevalancheStudioSideChatOpenRequest(onScreen: { workspaceId: string | null; conversationId: string | null }) {
  if (!pending || pending.workspaceId !== onScreen.workspaceId || pending.sourceConversationId !== onScreen.conversationId) return null
  const request = pending
  pending = null
  return request
}
