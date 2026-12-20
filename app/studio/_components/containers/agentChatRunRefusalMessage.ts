// Lot G — G1 (TR-10): what a person reads when Stop, Allow or Deny arrives after
// the run moved on. The server refuses with a code (`run_terminal:<runId>:run.cancelled`,
// `codevalanche_agent_approval_not_pending`, TR-11's `native_approval_expired`); the
// banner used to print that code as it was. These turn the codes that mean "too
// late" into one sentence from the Studio bundles. Any other refusal is left to its
// caller, so a real cause is never hidden behind them.
import {
  createCodevalancheStudioMessage,
  type CodevalancheStudioMessage,
} from "../../../../lib/localization/codevalancheStudioLocalization.ts"

const RUN_ENDED = /^run_terminal:/u
const NOT_PENDING = /^[a-z_]+_not_pending$/u

/** Whether a Stop was refused because its run had already ended (`run_terminal:…`). */
export function isAgentChatStopRefusalRunEnded(error: string | null | undefined): boolean {
  return typeof error === "string" && RUN_ENDED.test(error)
}

/** Stop refused because the run had already ended, however it ended. */
export function describeAgentChatStopRefusal(error: string | null | undefined): CodevalancheStudioMessage | null {
  return typeof error === "string" && RUN_ENDED.test(error)
    ? createCodevalancheStudioMessage("studio.remaining.automation.cancel.runNotRunning")
    : null
}

/**
 * Allow or Deny refused because nothing waits for the answer any more: the run
 * ended, the request was already answered, or the agent that asked is gone.
 */
export function describeAgentChatAnswerRefusal(response: {
  readonly error?: string | null
  readonly code?: unknown
}): CodevalancheStudioMessage | null {
  const error = typeof response.error === "string" ? response.error : ""
  // F15: `native_approval_not_delivered` — the answer was recorded, but the agent
  // stopped before receiving it, so for the run nothing was allowed or denied.
  return RUN_ENDED.test(error) || NOT_PENDING.test(error)
    || response.code === "native_approval_expired" || response.code === "native_approval_not_delivered"
    ? createCodevalancheStudioMessage("studio.runRefusal.answerNotNeeded")
    : null
}

// Lot G — G1 (UI-14 part 2): a question's answer that nothing waits for any more: the run ended,
// the question was already answered, or a newer question replaced it. An answer
// the server found invalid is not "too late" and is left to the caller.
// n10 V5: an MCP form or link already answered, replaced, or whose run ended (409 `elicitation_closed`).
const QUESTION_NOT_WAITING = new Set(["ask_user_question_already_settled", "ask_user_question_identity_mismatch", "elicitation_closed"])

export function describeAgentChatQuestionRefusal(response: {
  readonly error?: string | null
}): CodevalancheStudioMessage | null {
  const error = typeof response.error === "string" ? response.error : ""
  return RUN_ENDED.test(error) || QUESTION_NOT_WAITING.has(error)
    ? createCodevalancheStudioMessage("studio.runRefusal.questionNotNeeded")
    : null
}
