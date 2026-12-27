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
export type AgentChatSentEntry = { kind: string; body: string; createdAt: string; attachments?: readonly { id: string }[] }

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

/** The files of a saved draft that no message has taken since the draft was last saved. */
export function keepUnsentDraftFiles<File extends { id: string | null }>(input: {
  files: readonly File[]
  updatedAt: string
  entries: readonly AgentChatSentEntry[] | null | undefined
}): File[] {
  const savedAtMs = Date.parse(input.updatedAt)
  const sent = new Set((input.entries ?? [])
    .filter((entry) => entry.kind === "user" && !(Date.parse(entry.createdAt) < savedAtMs - CLOCK_SLACK_MS))
    .flatMap((entry) => entry.attachments?.map((file) => file.id) ?? []))
  return input.files.filter((file) => !file.id || !sent.has(file.id))
}

/**
 * The messages the queue holds, read as sent ones: the page can die after the queue took a message and before the
 * emptied box is saved, and the words then came back into the box while their message was still waiting its turn.
 * A row without an id is only this page's own copy: nothing has taken those words yet.
 */
export function readQueuedAsSentEntries(prompts: readonly {
  queueRowId?: string; body: string; displayBody?: string; createdAt: string; attachments: readonly { id: string | null }[]
}[]): AgentChatSentEntry[] {
  return prompts.filter((prompt) => prompt.queueRowId).map((prompt) => ({
    kind: "user", body: prompt.displayBody ?? prompt.body, createdAt: prompt.createdAt,
    attachments: prompt.attachments.flatMap((file) => file.id ? [{ id: file.id }] : []),
  }))
}
