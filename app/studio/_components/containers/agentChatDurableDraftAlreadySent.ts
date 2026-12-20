/**
 * A saved draft whose words the conversation already holds as a sent message
 * is not a draft any more (P3, 28 Nov 2026): the app was stopped abruptly
 * 1.5 s after Send, before the run's admission cleared the saved copy, and the
 * restart put the sent words back into the box under their own bubble.
 *
 * Between Send and admission the box keeps a "pending admission" copy only in
 * memory, so the saved copy on disk is still the typed text. This check runs
 * where that copy comes back: a user message with the same words, recorded no
 * earlier than the draft was last typed, means the words were sent.
 */
export type AgentChatSentEntry = { kind: string; body: string; createdAt: string }

/** One second of slack: the draft time is the renderer's clock, the message time the server's, on one machine. */
const CLOCK_SLACK_MS = 1_000

export function isDurableDraftAlreadySent(input: {
  draft: { body: string; updatedAt?: string | null } | null | undefined
  entries: readonly AgentChatSentEntry[] | null | undefined
}): boolean {
  const words = input.draft?.body.trim()
  if (!words || !input.entries?.length) return false
  const typedAtMs = Date.parse(input.draft?.updatedAt ?? "")
  return input.entries.some((entry) => {
    if (entry.kind !== "user" || entry.body.trim() !== words) return false
    if (!Number.isFinite(typedAtMs)) return true
    const sentAtMs = Date.parse(entry.createdAt)
    return Number.isFinite(sentAtMs) && sentAtMs >= typedAtMs - CLOCK_SLACK_MS
  })
}
