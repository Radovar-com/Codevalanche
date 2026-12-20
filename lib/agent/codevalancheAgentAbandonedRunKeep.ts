import type { CodevalancheAgentRunState } from "./codevalancheAgentPlatformKernel.ts"
import { hasCodevalancheAgentSubscriptionQuotaPause } from "./codevalancheAgentSubscriptionQuotaContract.ts"

/**
 * H97 / #83: what keeps a lost run OPEN when the startup settlement asks about
 * it (`settleCodevalancheAgentApiRuntimeAbandonedRun`). Every answer here is a
 * refusal to close; null means "nothing here keeps it".
 *
 * `closeWaitingOnUser` (#83, owner 11 Oct 2026): the caller has established that
 * the run showed no sign of life for more than 48 hours and that its worker is
 * provably gone. A question or an approval nobody answered then no longer keeps
 * it: it is stopped like a person's Stop would stop it (the question is
 * withdrawn and the reducer stands the run down from the user). A usage-limit
 * pause is ALWAYS kept -- the background resumer owns it.
 */

export type CodevalancheAgentAbandonedRunKeep = {
  readonly outcome: "kept"
  readonly why: "waiting_on_user" | "waiting_for_limit_reset" | "tool_still_running"
}

const keep = (why: CodevalancheAgentAbandonedRunKeep["why"]): CodevalancheAgentAbandonedRunKeep => ({ outcome: "kept", why })

function hasPendingQuestion(state: CodevalancheAgentRunState): boolean {
  const status = state.pendingUserQuestion?.status
  return status === "waiting" || status === "answered"
}

/** Before anything is written: a person's question, or a usage limit to reset. */
export function keepCodevalancheAgentAbandonedRunBeforeSettling(
  state: CodevalancheAgentRunState,
  closeWaitingOnUser: boolean,
): CodevalancheAgentAbandonedRunKeep | null {
  if (hasPendingQuestion(state) && !closeWaitingOnUser) return keep("waiting_on_user")
  if (state.status === "running" && hasCodevalancheAgentSubscriptionQuotaPause(state.toolCalls)) {
    return keep("waiting_for_limit_reset")
  }
  return null
}

/**
 * After the interrupted-turn rule ran and the run has not ended: an approval a
 * person can still give, a tool nobody can account for, or a question that a
 * Stop already asked for can no longer withdraw.
 */
export function keepCodevalancheAgentAbandonedRunAfterReconcile(
  state: CodevalancheAgentRunState,
  closeWaitingOnUser: boolean,
): CodevalancheAgentAbandonedRunKeep | null {
  if (state.pendingApprovalIds.length > 0 && !closeWaitingOnUser) return keep("waiting_on_user")
  // A tool waiting on a question is "running" only because it asked; the Stop
  // withdraws the question and ends that tool with it.
  const questionToWithdraw = closeWaitingOnUser && hasPendingQuestion(state)
  if (!questionToWithdraw && state.toolCalls.some((toolCall) => toolCall.status === "running")) {
    return keep("tool_still_running")
  }
  if (questionToWithdraw && (state.status === "failed" || state.cancelRequested)) return keep("waiting_on_user")
  return null
}
