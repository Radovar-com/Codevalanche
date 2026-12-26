import { isActionError, operationContracts } from "../../../../lib/generated/contracts/agent-actions/index.ts"
import {
  createCodevalancheStudioMessage,
  type CodevalancheStudioMessage,
} from "../../../../lib/localization/codevalancheStudioLocalization.ts"

function runEnded(operation: keyof typeof operationContracts, error: unknown) {
  return typeof error === "string" && operationContracts[operation].policy.values.terminalErrorPrefix.some(prefix => error.startsWith(prefix))
}

type RefusalCodes<K extends "runs.approve" | "runs.question"> =
  readonly (typeof operationContracts)[K]["policy"]["errors"][number][]

const approvalClosed: RefusalCodes<"runs.approve"> = operationContracts["runs.approve"].policy.values.closedRequestErrors

function isClosedApproval(value: unknown) {
  // Older providers returned the short spelling before the HTTP owner prefixed it.
  if (value === "approval_not_pending") return true
  return isActionError("runs.approve", value) && approvalClosed.some(code => code === value)
}

/** Whether a Stop was refused because its run had already ended (`run_terminal:…`). */
export function isAgentChatStopRefusalRunEnded(error: string | null | undefined): boolean {
  return runEnded("runs.cancel", error)
}

/** Stop refused because the run had already ended, however it ended. */
export function describeAgentChatStopRefusal(error: string | null | undefined): CodevalancheStudioMessage | null {
  return runEnded("runs.cancel", error)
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
  return runEnded("runs.approve", error) || isClosedApproval(error) || isClosedApproval(response.code)
    ? createCodevalancheStudioMessage("studio.runRefusal.answerNotNeeded")
    : null
}

const questionClosed: RefusalCodes<"runs.question"> = operationContracts["runs.question"].policy.values.closedRequestErrors

export function isAgentChatInvalidForm(error: unknown): boolean {
  const invalid: RefusalCodes<"runs.question"> = operationContracts["runs.question"].policy.values.invalidFormErrors
  return isActionError("runs.question", error) && invalid.some(code => code === error)
}

export function describeAgentChatQuestionRefusal(response: {
  readonly error?: string | null
}): CodevalancheStudioMessage | null {
  const error = typeof response.error === "string" ? response.error : ""
  return runEnded("runs.question", error) || (isActionError("runs.question", error) && questionClosed.some(code => code === error))
    ? createCodevalancheStudioMessage("studio.runRefusal.questionNotNeeded")
    : null
}
