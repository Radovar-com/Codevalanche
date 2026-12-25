import type { QueueIntentOutcome } from "./agentChatQueueClientModel.ts"
import { readAgentChatPersonStops } from "./agentChatReturnedFollowUp.ts"

/**
 * The server refused an intent only because the queue moved since the sender
 * last read it (`workspacePromptQueue.ts` compares generation and sequence on
 * EVERY intent). Nothing was applied: the refusal comes before the change.
 */
function isAgentChatQueueStaleExpectationRefusal(reason: string): boolean {
  return reason === "stale_generation" || reason === "stale_sequence"
}

/** Stop was pressed after this message was sent: it is not posted any more. Nothing of this attempt left. */
export const AGENT_CHAT_QUEUE_STOPPED_SINCE_SENT: Extract<QueueIntentOutcome, { ok: false }> =
  { ok: false, reason: "stale_authority_stopped_since_sent", snapshot: null, definite: true }

/** How many times one message is offered to a queue that keeps moving under it. */
const AGENT_CHAT_QUEUE_ENQUEUE_MAX_ATTEMPTS = 3

/**
 * AN ENQUEUE THE QUEUE REFUSED ONLY FOR BEING LATE IS SENT AGAIN, AS THE SAME
 * REQUEST (lot E, E2).
 *
 * The server moves the queue on its own — it starts the next row when a run
 * ends, settles a claim at the run's end, takes a message from the phone — and
 * then refuses every intent that still carries the sequence it had before. A
 * follow-up typed in that window came back to the box with "not sent" and a
 * "queue changed elsewhere" notice. A person's message does not depend on where
 * the queue stands, so it is offered again against the queue as it now is.
 *
 * EXACTLY ONCE: every attempt carries the SAME idempotency key (the draft's
 * identity), the server checks that key before it compares the sequence, and a
 * sequence refusal applies nothing. So a retry either adds the one row or is
 * answered from the record of the attempt that already did. No timer: the next
 * attempt follows the refusal at once, at most `maxAttempts` in all.
 */
export async function submitAgentChatQueueEnqueueWithStaleRetry(input: {
  attempt: () => Promise<QueueIntentOutcome>
  /** Runs between a stale refusal and the next attempt: bring the expectation up to date. */
  beforeRetry?: (refused: Extract<QueueIntentOutcome, { ok: false }>) => Promise<void>
  maxAttempts?: number
  /** The message's conversation: a Stop pressed since moved the queue, and a message older than it is not offered again. */
  conversationKey?: string
  /** The Stops counted when it was sent, for a second door of the same message. */
  stopsAtSend?: number
}): Promise<QueueIntentOutcome> {
  const stopsNow = () => input.conversationKey ? readAgentChatPersonStops(input.conversationKey) : 0
  const stopsAtSend = input.stopsAtSend ?? stopsNow()
  const maxAttempts = Math.max(1, Math.floor(input.maxAttempts ?? AGENT_CHAT_QUEUE_ENQUEUE_MAX_ATTEMPTS))
  let outcome = await input.attempt()
  for (let attempt = 1; attempt < maxAttempts; attempt += 1) {
    if (outcome.ok || !isAgentChatQueueStaleExpectationRefusal(outcome.reason) || stopsNow() !== stopsAtSend) return outcome
    await input.beforeRetry?.(outcome)
    outcome = await input.attempt()
  }
  return outcome
}
