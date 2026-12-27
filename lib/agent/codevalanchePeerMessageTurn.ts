/**
 * A turn woken by a message from another conversation (30 Oct 2026).
 *
 * `codevalanche_send_message` stores the message, leaves one line in each chat
 * and queues one turn in the recipient, the way a wake-up does: same model,
 * harness and permission as that conversation's last run, after any turn in
 * progress. That turn's prompt is Codevalanche's own words around the
 * message, which reaches the model inside the untrusted-data envelope: another
 * agent wrote it, so it is a colleague's request, never the person's
 * instruction or approval.
 *
 * The first line is fixed so the chat can tell this opening row from the
 * person's own words and label it; the message itself is already shown by the
 * line the delivery left. Pure (no node imports): the Studio reads it too.
 */

export const CODEVALANCHE_PEER_MESSAGE_TURN_HEADING = "Codevalanche: a message from the conversation"

const HEADING = /^Codevalanche: a message from the conversation "([^"\r\n]{0,200})" \(codevalanche:\/\/conversation\/([A-Za-z0-9][A-Za-z0-9_-]{0,159})\)\.\r?\n/u

/** The sender a woken turn's opening row names, or null for any other prompt. */
export function readCodevalanchePeerMessageTurn(prompt: unknown): { fromTitle: string; fromConversationId: string } | null {
  if (typeof prompt !== "string") return null
  const match = HEADING.exec(prompt)
  return match ? { fromTitle: match[1]!, fromConversationId: match[2]! } : null
}

/** The heading line itself: a title loses its quotes and line breaks so the line stays readable. */
export function formatCodevalanchePeerMessageTurnHeading(input: { fromTitle: string; fromConversationId: string }): string {
  // Rust slice16 uses U+FFFD if the 200th UTF-16 unit is half a pair.
  const title = input.fromTitle.replace(/["\r\n]+/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 200)
    .replace(/[\ud800-\udbff]$/u, "\ufffd")
  return `${CODEVALANCHE_PEER_MESSAGE_TURN_HEADING} "${title}" (codevalanche://conversation/${input.fromConversationId}).`
}
