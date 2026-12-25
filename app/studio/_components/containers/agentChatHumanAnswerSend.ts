import { isDecisionTimeout, limitApprovalReason } from "../../../../lib/agent/codevalancheAgentApprovalInput.ts"
import { isApprovalId, isApprovalScope, operationContracts } from "../../../../lib/generated/contracts/agent-actions/index.ts"
import type { AgentMessageResponses } from "../../../../lib/agent/codevalancheAgentMessage.generated.ts"
import { listCodevalancheAgentStudioPendingApprovals } from "../../../../lib/agent/codevalancheAgentStudioPendingApproval.ts"
import type { CodevalancheAgentStudioProjection } from "../../../../lib/agent/codevalancheAgentStudioProjection.ts"
import type { CodevalancheAgentHumanResponseExpectedRequest } from "../../../../lib/agent/codevalancheAgentHumanResponseProvenance.ts"
import type { CodevalancheAgentElicitationAnswer, CodevalancheAgentUserQuestionAnswers } from "../../../../lib/agent/codevalancheAgentWireTypes.ts"
import { answerCodevalancheAgentElicitation, answerCodevalancheAgentUserQuestion, approveCodevalancheAgentRun, rejectCodevalancheAgentRunApproval } from "../../../../lib/agent/codevalancheAgentProtocolClient.ts"
import { createCodevalancheStudioMessage, translateCodevalancheStudioMessage, type CodevalancheStudioDisplayMessage, type CodevalancheStudioLocaleKey } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { truncateCodevalancheText } from "../../../../lib/codevalanche/text/codevalancheTextBoundary.ts"
import { describeAgentChatAnswerRefusal, describeAgentChatQuestionRefusal, isAgentChatInvalidForm } from "./agentChatRunRefusalMessage.ts"
import { formatCodevalancheStudioFailure, readCodevalancheStudioFailureReason } from "../codevalancheStudioFailureMessage.ts"

/**
 * The one way an answer to an agent's request leaves the app: the chat's cards
 * (`agentChatDesktopRunControlActions`) and the project's DECISIONS list
 * (SPEC-DECISIONS §3, Maintainer 14 Nov 2026) both send through here, so a click in
 * either place is the same request, fenced to the card that was on screen.
 */

type Projection = Pick<CodevalancheAgentStudioProjection, "runId" | "pendingApproval" | "olderPendingApprovals" | "pendingRemoteApproval" | "pendingUserQuestion">
type FetchLike = typeof fetch
/** The protocol calls; tests hand in their own. */
export type CodevalancheAgentAnswerClient = {
  approve: typeof approveCodevalancheAgentRun
  reject: typeof rejectCodevalancheAgentRunApproval
  answer: typeof answerCodevalancheAgentUserQuestion
  elicitation: typeof answerCodevalancheAgentElicitation
}
const PROTOCOL_CLIENT: CodevalancheAgentAnswerClient = {
  approve: approveCodevalancheAgentRun, reject: rejectCodevalancheAgentRunApproval, answer: answerCodevalancheAgentUserQuestion,
  elicitation: answerCodevalancheAgentElicitation,
}

function answerTransportFailure(error: unknown): { ok: false; error: string; details?: never } {
  if (isDecisionTimeout(error)) return { ok: false, error: "native_request_timeout" }
  throw error
}

function unconfirmedAnswer(runId: string) {
  return { ok: false, runId, notNeeded: false, unconfirmed: true,
    message: createCodevalancheStudioMessage("studio.failure.appBusy"),
    notice: createCodevalancheStudioMessage("studio.composer.steer.unconfirmed") } as const
}

function describeAnswerFailure(error: string | undefined, fallback: CodevalancheStudioLocaleKey) {
  return formatCodevalancheStudioFailure(fallback, readCodevalancheStudioFailureReason(error))
}

// Capture the rendered card's immutable occurrence, never a newer lookup at click time.
const codevalancheAgentAnswerExpectation = (card?: CodevalancheAgentHumanResponseExpectedRequest | null) => ({
  ...(card?.expectedRequestEventRef !== undefined ? { expectedRequestEventRef: card.expectedRequestEventRef } : {}),
  ...(card?.expectedRequestRevision !== undefined ? { expectedRequestRevision: card.expectedRequestRevision } : {}),
})

/** The answer as the new turn carries it when nobody waits for it any more (the server decides). */
function codevalancheAgentUnwaitedAnswerPrompt(projection: Projection | null, approvalId: string, scope: string, allowed: boolean): string {
  const card = listCodevalancheAgentStudioPendingApprovals(projection).find(card => card.approvalId === approvalId)
  const label = translateCodevalancheStudioMessage(createCodevalancheStudioMessage(scope === "terminal.exec"
    ? "studio.runCard.approval.scopeTerminal" : scope === "fs.write" ? "studio.runCard.approval.scopeFileChanges" : "studio.runCard.approval.scopeRemote"))
  const preview = card?.previewStart ? null : card?.commandPreview || card?.computerUse?.application || card?.mcpToolName
  // eslint-disable-next-line no-control-regex
  const line = (preview ? `${label}: ${preview}` : label).replace(/[\u0000-\u001f\u007f\s]+/gu, " ").trim()
  const limit: { readonly value: number; readonly unit: "utf16" } = operationContracts["runs.approve"].policy.limits.resumeAction
  const action = line.length > limit.value ? `${truncateCodevalancheText(line, limit.value - 1)}…` : line
  return translateCodevalancheStudioMessage(createCodevalancheStudioMessage(
    allowed ? "studio.recovery.allowedPrompt" : "studio.recovery.declinedPrompt", { action }))
}

function codevalancheAgentResumedRunId(response: AgentMessageResponses["runs.approve" | "runs.question"] | ReturnType<typeof answerTransportFailure>) {
  return response.ok && response.resumed === true && response.nextRunId ? response.nextRunId : null
}

export type CodevalancheAgentAnswerOutcome =
  | { ok: true; runId: string; nextRunId: string | null }
  /** `notNeeded`: nothing waits for it any more (answered elsewhere, ended, expired). */
  | { ok: false; runId: string; message: CodevalancheStudioDisplayMessage; notNeeded: boolean; unconfirmed?: true; notice?: CodevalancheStudioDisplayMessage }

export type CodevalancheAgentApprovalChoice = "once" | "always" | "deny"

/** Allow once, allow always (`batched`) or deny one approval of `projection`'s run. */
export async function sendCodevalancheAgentApprovalAnswer(input: {
  projection: Projection
  approvalId: string
  scope: string
  choice: CodevalancheAgentApprovalChoice
  /** The owner's words with a "Deny", sent only where the card says the agent receives them. */
  reason?: string
  fetchImpl?: FetchLike
  client?: Partial<CodevalancheAgentAnswerClient>
}): Promise<CodevalancheAgentAnswerOutcome | null> {
  const client = { ...PROTOCOL_CLIENT, ...input.client }
  const runId = input.projection.runId
  if (!runId || !input.approvalId) return null
  if (!isApprovalScope(input.scope) || !isApprovalId(input.approvalId)) return null
  const card = [...listCodevalancheAgentStudioPendingApprovals(input.projection), input.projection.pendingRemoteApproval]
    .find(card => card?.approvalId === input.approvalId)
  if (!card || card.scope !== input.scope) return null
  const allowed = input.choice === "once" || input.choice === "always"
  if (!allowed && input.choice !== "deny") return null
  const reason = !allowed && card && "denyReason" in card && card.denyReason ? limitApprovalReason(input.reason?.trim() ?? "") : undefined
  const resumePrompt = codevalancheAgentUnwaitedAnswerPrompt(input.projection, input.approvalId, input.scope, allowed)
  const response = await (allowed
    ? client.approve({ runId, approvalId: input.approvalId, scope: input.scope,
      ...(input.choice === "always" ? { batched: true } : {}), ...codevalancheAgentAnswerExpectation(card), resumePrompt }, input.fetchImpl)
    : client.reject({ runId, approvalId: input.approvalId, scope: input.scope,
      ...(reason ? { reason } : {}), ...codevalancheAgentAnswerExpectation(card), resumePrompt }, input.fetchImpl)
  ).catch(answerTransportFailure)
  const nextRunId = codevalancheAgentResumedRunId(response)
  if (nextRunId) return { ok: true, runId, nextRunId }
  if (response.ok) return { ok: true, runId, nextRunId: null }
  // Lot G — G1 (TR-10b): an answer nothing waits for any more is a sentence, not the code.
  if (response.error === "native_request_timeout") return unconfirmedAnswer(runId)
  const notNeeded = describeAgentChatAnswerRefusal(response)
  return { ok: false, runId, notNeeded: !!notNeeded, message: notNeeded
    ?? describeAnswerFailure(response.error, allowed ? "studio.runRefusal.approveFailed" : "studio.runRefusal.denyFailed") }
}

/** The answers to the question `projection`'s run asks. */
export async function sendCodevalancheAgentQuestionAnswer(input: {
  projection: Projection
  answers: CodevalancheAgentUserQuestionAnswers
  fetchImpl?: FetchLike
  client?: Partial<CodevalancheAgentAnswerClient>
}): Promise<(CodevalancheAgentAnswerOutcome & { requestId: string }) | null> {
  const runId = input.projection.runId
  const question = input.projection.pendingUserQuestion
  const requestId = question?.requestId
  if (!runId || !requestId) return null
  // f67: nothing waits for the answer any more (a restart, an ended turn): the
  // server carries it into a new turn that opens with this line, in the person's language.
  const resumePrompt = translateCodevalancheStudioMessage(createCodevalancheStudioMessage("studio.recovery.answeredPrompt"))
  const response = await ({ ...PROTOCOL_CLIENT, ...input.client }).answer({ runId, requestId, answers: input.answers,
    ...codevalancheAgentAnswerExpectation(question), resumePrompt }, input.fetchImpl).catch(answerTransportFailure)
  const nextRunId = codevalancheAgentResumedRunId(response)
  if (nextRunId) return { ok: true, runId, nextRunId, requestId }
  if (response.ok) return { ok: true, runId, nextRunId: null, requestId }
  if (response.error === "native_request_timeout") return { ...unconfirmedAnswer(runId), requestId }
  const notNeeded = describeAgentChatQuestionRefusal(response)
  return { ok: false, runId, requestId, notNeeded: !!notNeeded, message: notNeeded
    ?? describeAnswerFailure(response.error, "studio.runRefusal.questionFailed") }
}

/**
 * n10 V5: the owner's Accept, Decline or Cancel on an MCP server's form or link, fenced to the card on
 * screen like any other answer. A field the server refused comes back named (`problem`), so the card
 * can say it under that field; one nothing waits for any more is the "no longer waiting" sentence.
 */
export async function sendCodevalancheAgentElicitationAnswer(input: {
  projection: Projection
  answer: CodevalancheAgentElicitationAnswer
  fetchImpl?: FetchLike
  client?: Partial<CodevalancheAgentAnswerClient>
}): Promise<(CodevalancheAgentAnswerOutcome & { requestId: string; problem?: { field: string; rule: string } }) | null> {
  const runId = input.projection.runId
  const question = input.projection.pendingUserQuestion
  const requestId = question?.requestId
  if (!runId || !requestId) return null
  const response = await ({ ...PROTOCOL_CLIENT, ...input.client }).elicitation({ runId, requestId, elicitation: input.answer,
    ...codevalancheAgentAnswerExpectation(question) }, input.fetchImpl).catch(answerTransportFailure)
  if (response.ok) return { ok: true, runId, nextRunId: null, requestId }
  if (response.error === "native_request_timeout") return { ...unconfirmedAnswer(runId), requestId }
  const notNeeded = describeAgentChatQuestionRefusal(response)
  const field = isAgentChatInvalidForm(response.error) && typeof response.details?.field === "string" ? response.details.field : null
  return { ok: false, runId, requestId, notNeeded: !!notNeeded,
    ...(field !== null ? { problem: { field, rule: typeof response.details?.rule === "string" ? response.details.rule : "invalid" } } : {}),
    message: notNeeded ?? describeAnswerFailure(response.error, "studio.runRefusal.questionFailed") }
}
