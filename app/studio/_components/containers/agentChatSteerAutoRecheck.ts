/**
 * The automatic re-check of a steered message nobody could confirm (owner
 * mockup, 24 Oct 2026): its bubble stays in the conversation, faded, saying
 * "Checking…", and the Studio asks again by itself -- the SAME words to the
 * SAME run under the SAME identity, so a delivery that did happen is answered
 * "delivered" and never repeated, and a definite "not delivered" queues it.
 *
 * A bounded schedule, then the person decides: once every check has come back
 * unknown, the bubble says "Not confirmed yet." with Send again. RETIRED HERE:
 * the red "Unconfirmed -- it may have reached the agent" box with Send again
 * from the first unknown answer, and its toast.
 *
 * One schedule per message, whichever render's actions asked for it: the
 * submit actions are rebuilt on every render, the schedule is not.
 */
export const AGENT_CHAT_STEER_RECHECK_DELAYS_MS: readonly number[] = Object.freeze([2_000, 5_000, 15_000, 30_000])

export type AgentChatSteerRecheckSchedule = (run: () => void, delayMs: number) => void

const checksDone = new Map<string, number>()
// Each waiting check by its own token: a check whose message was answered (or
// sent again by hand) since it was planned finds its token gone, or replaced
// by a fresh round's, and does nothing.
const waiting = new Map<string, symbol>()

export function buildAgentChatSteerRecheckKey(conversationKey: string, attempt: { readonly runId: string; readonly messageId: string }): string {
  return JSON.stringify([conversationKey, attempt.runId, attempt.messageId])
}

/**
 * Plans the next check of this message. Returns false when the checks are
 * spent (the caller then offers Send again), true when one is waiting -- the
 * one already waiting counts, so a second ask never doubles the schedule.
 */
export function scheduleAgentChatSteerRecheck(input: {
  readonly key: string
  readonly check: () => void
  readonly schedule?: AgentChatSteerRecheckSchedule
}): boolean {
  if (waiting.has(input.key)) return true
  const done = checksDone.get(input.key) ?? 0
  const delay = AGENT_CHAT_STEER_RECHECK_DELAYS_MS[done]
  if (delay === undefined) return false
  const token = Symbol(input.key)
  waiting.set(input.key, token)
  const schedule = input.schedule ?? ((run, delayMs) => { setTimeout(run, delayMs) })
  schedule(() => {
    // Answered meanwhile: forgetAgentChatSteerRecheck took this check back.
    // RETIRED HERE: the caller asked the composer's "pending" steer whether
    // the message was still unanswered -- but other words sent meanwhile take
    // that slot too, and the bubble then said "Checking…" for good.
    if (waiting.get(input.key) !== token) return
    waiting.delete(input.key)
    checksDone.set(input.key, done + 1)
    input.check()
  }, delay)
  return true
}

/** The message has an answer (delivered, or queued): nothing more to check. */
export function forgetAgentChatSteerRecheck(key: string): void {
  checksDone.delete(key)
  waiting.delete(key)
}
