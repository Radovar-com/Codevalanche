/**
 * THE MESSAGE PUT BACK AFTER A FAILED SEND IS A RETRY OF THAT SEND
 * (lane L2-A, round 4 — integrator's decision under the owner's delegation, 22 Sep 2026).
 *
 * When a direct send fails, the Studio puts the words back in the message box
 * and the messages queued behind it wait, paused. Sent again, those words used
 * to join the queue BEHIND their own follow-ups (the H99 rule for a send with
 * rows waiting), so "change it" ran after "test it". A retry keeps its place:
 * it goes first, and the paused follow-ups follow in their order.
 *
 * The marker belongs to the FAILED ATTEMPT, not to the text: the person may
 * fix a typo and it is still the same message being retried. It is dropped
 * when the box is emptied — whatever is typed next is a new message — and it
 * lives per conversation, so a draft sent in another conversation never
 * carries it. It is in memory only: after a restart the H99 rule applies.
 */
export type AgentChatFailedSendRetryMarkers = {
  /** The Studio put a failed attempt's words back in this conversation's box. */
  attach(conversationKey: string, failedDraftId: string): void
  /** The box changed; an empty box ends the retry. */
  observePrompt(conversationKey: string, prompt: string): void
  /** The failed attempt this conversation's box is a retry of, if any. */
  peek(conversationKey: string): string | null
  /** Read and drop: the retry is being sent now. */
  take(conversationKey: string): string | null
  clear(): void
}

export function createAgentChatFailedSendRetryMarkers(): AgentChatFailedSendRetryMarkers {
  const markers = new Map<string, string>()
  return {
    attach(conversationKey, failedDraftId) {
      const id = failedDraftId.trim()
      if (conversationKey && id) markers.set(conversationKey, id)
    },
    observePrompt(conversationKey, prompt) {
      if (!prompt.trim()) markers.delete(conversationKey)
    },
    peek(conversationKey) {
      return markers.get(conversationKey) ?? null
    },
    take(conversationKey) {
      const id = markers.get(conversationKey) ?? null
      markers.delete(conversationKey)
      return id
    },
    clear() {
      markers.clear()
    },
  }
}
