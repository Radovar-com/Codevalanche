import { operationContracts } from "../generated/contracts/agent-actions/index.ts"
import { addCodevalancheAgentTimestampDuration } from "./codevalancheAgentTimestamp.ts"
import { validQuestionId } from "./codevalancheAgentUserQuestionId.ts"
import type {
  CodevalancheAgentProviderResult,
  CodevalancheAgentUserQuestion,
  CodevalancheAgentUserQuestionAnswers,
  CodevalancheAgentUserQuestionProjection,
  CodevalancheAgentUserQuestionRequestedPayload,
} from "./codevalancheAgentPlatformKernel.ts"

// A question is answered on the user's clock, the way Claude Code's own
// AskUserQuestion waits in the terminal. `expiresAt` stays on the record for
// the schema; nothing acts on it (owner, 2026-09-09: no limit the harness
// does not have).
const { limits, values, deadlines } = operationContracts["runs.question"].policy
const lifetime: { readonly value: number; readonly unit: "ms" } = deadlines.cardLifetime
const count = (limit: { readonly value: number; readonly unit: "items" }) => limit.value
const units = (limit: { readonly value: number; readonly unit: "utf16" }) => limit.value

export function questionIdentityPayload(pending: CodevalancheAgentUserQuestionProjection) {
  return {
    requestId: pending.requestId,
    toolCallId: pending.toolCallId,
    providerId: pending.providerId,
  }
}

export function cloneUserQuestionAnswers(answers: CodevalancheAgentUserQuestionAnswers): CodevalancheAgentUserQuestionAnswers {
  return Object.fromEntries(Object.entries(answers).map(([questionId, answer]) => [questionId, {
    ...(answer.selectedOptionIds ? { selectedOptionIds: [...answer.selectedOptionIds] } : {}),
    ...(answer.freeText !== undefined ? { freeText: answer.freeText } : {}),
  }]))
}

export function isValidUserQuestionAnswers(
  questions: CodevalancheAgentUserQuestion[],
  answers: CodevalancheAgentUserQuestionAnswers,
): boolean {
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) return false
  if (Object.keys(answers).some((id) => !questions.some((question) => question.id === id))) return false
  return questions.every((question) => {
    const answer = answers[question.id]
    if (!answer || typeof answer !== "object" || Array.isArray(answer)) return false
    const selected = answer.selectedOptionIds || []
    if (!Array.isArray(selected) || selected.some((id) => !question.options.some((option) => option.id === id))) return false
    if (!question.multiSelect && selected.length > 1) return false
    const freeText = answer.freeText?.trim() || ""
    if (freeText && !question.allowOther) return false
    return selected.length > 0 || freeText.length > 0
  })
}
export function normalizeUserQuestionInterruption(input: {
  result: Extract<CodevalancheAgentProviderResult, { ok: true }>
  toolCallId: string
  providerId: string
  now: string
}): CodevalancheAgentUserQuestionRequestedPayload {
  return normalizeUserQuestionRequest({ ...input, request: input.result.interruption?.request })
}

function normalizeUserQuestionRequest(input: {
  request: { requestId: string; questions: CodevalancheAgentUserQuestion[] } | undefined
  toolCallId: string
  providerId: string
  now: string
}): CodevalancheAgentUserQuestionRequestedPayload {
  const request = input.request
  if (!request || !validQuestionId(request.requestId) || request.questions.length === 0) {
    throw new Error("ask_user_question_request_invalid")
  }
  if (!isValidUserQuestionDefinition(request.questions)) throw new Error("ask_user_question_request_invalid")
  const expiresAt = addCodevalancheAgentTimestampDuration(input.now, lifetime.value)
  if (!expiresAt) throw new Error("ask_user_question_timestamp_invalid")
  return {
    requestId: request.requestId,
    toolCallId: input.toolCallId,
    providerId: input.providerId,
    expiresAt,
    questions: request.questions.map((question) => ({
      ...question,
      options: question.options.map((option) => ({ ...option })),
    })),
  }
}

/**
 * Owner, 9 Oct 2026 (live register #31): a resumed turn that asks a NEW
 * question is shown like the first one, on the same running tool call, and its
 * answer resumes that call once more. The answered question asked again, or a
 * question that cannot be shown, is null: the caller fails the resume.
 */
export function readFollowUpUserQuestion(
  result: Extract<CodevalancheAgentProviderResult, { ok: true }>,
  input: { answeredRequestId: string; toolCallId: string; providerId: string; now: string },
): CodevalancheAgentUserQuestionRequestedPayload | null {
  if (!result.interruption || result.interruption.request.requestId === input.answeredRequestId) return null
  try {
    return normalizeUserQuestionInterruption({ result, toolCallId: input.toolCallId, providerId: input.providerId, now: input.now })
  } catch {
    return null
  }
}

function isValidUserQuestionDefinition(
  questions: CodevalancheAgentUserQuestion[],
): boolean {
  if (questions.length === 0 || questions.length > count(limits.questions)) return false
  const ids = new Set<string>()
  return questions.every((question) => {
    if (
      !validQuestionId(question.id)
      || ids.has(question.id)
      || (!question.prompt.trim() && !values.questionPromptCodes.some(code => code === question.promptCode))
      || question.prompt.length > units(limits.questionPrompt)
      || (question.header?.length || 0) > units(limits.questionHeader)
      || question.options.length > count(limits.questionOptions)
    ) return false
    ids.add(question.id)
    const optionIds = new Set<string>()
    return question.options.every((option) => {
      if (
        !validQuestionId(option.id)
        || optionIds.has(option.id)
        || !option.label.trim()
        || option.label.length > units(limits.optionLabel)
        || (option.description?.length || 0) > units(limits.optionDescription)
      ) return false
      optionIds.add(option.id)
      return true
    })
  })
}

/**
 * #56 (owner GO, 11 Oct 2026: Claude Code asks on stdio, as it asks the Agent
 * SDK): a question the harness HOLDS its turn for. Claude Code sends
 * AskUserQuestion as a `can_use_tool` request and waits for the answers in
 * `updatedInput`; the same question card shows it while the turn waits, and
 * the person's answer goes back to the waiting harness instead of becoming the
 * next message.
 *
 * The journal is the one the card already reads: `user_question.requested`
 * while the turn waits; `user_question.answered` then
 * `user_question.resume_started` once the answer reached the harness (the turn
 * goes on, and its tool result settles the question); `user_question.cancelled`
 * when the question is withdrawn (Stop, the harness withdrew it, the turn
 * ended). Waiters live in this process only: after a restart nobody waits, and
 * an answer takes the next-message path the card has always used.
 */
type CodevalancheAgentLiveUserQuestionWaiter = {
  readonly deliver: (answers: CodevalancheAgentUserQuestionAnswers) => void
  readonly withdraw: (journal: boolean) => void
}

type CodevalancheAgentLiveUserQuestionGlobal = typeof globalThis & {
  __codevalancheAgentLiveUserQuestions?: Map<string, CodevalancheAgentLiveUserQuestionWaiter>
}

function liveUserQuestionWaiters(): Map<string, CodevalancheAgentLiveUserQuestionWaiter> {
  const target = globalThis as CodevalancheAgentLiveUserQuestionGlobal
  target.__codevalancheAgentLiveUserQuestions ??= new Map()
  return target.__codevalancheAgentLiveUserQuestions
}

function liveUserQuestionKey(runId: string, requestId: string): string {
  return `${runId}/${requestId}`
}

export function askCodevalancheAgentLiveUserQuestion(input: {
  runId: string | null
  toolCallId: string
  providerId: string
  now: () => string
  question: { requestId: string; questions: CodevalancheAgentUserQuestion[]; signal: AbortSignal }
  pending: () => CodevalancheAgentUserQuestionProjection | null
  append: (kind: "user_question.requested" | "user_question.cancelled", payload: Record<string, unknown>) => void
}): Promise<CodevalancheAgentUserQuestionAnswers> {
  const { runId, question } = input
  if (!runId) return Promise.reject(new Error("ask_user_question_run_missing"))
  if (question.signal.aborted) return Promise.reject(new Error("ask_user_question_withdrawn"))
  const key = liveUserQuestionKey(runId, question.requestId)
  const waiters = liveUserQuestionWaiters()
  if (waiters.has(key)) return Promise.reject(new Error("ask_user_question_already_pending"))
  let requested: CodevalancheAgentUserQuestionRequestedPayload
  try {
    requested = normalizeUserQuestionRequest({ request: question, toolCallId: input.toolCallId, providerId: input.providerId, now: input.now() })
    input.append("user_question.requested", requested)
  } catch (error) {
    return Promise.reject(error)
  }
  const identity = { requestId: requested.requestId, toolCallId: requested.toolCallId, providerId: requested.providerId }
  return new Promise((resolve, reject) => {
    const release = () => {
      if (waiters.get(key) === waiter) waiters.delete(key)
      question.signal.removeEventListener("abort", onAbort)
    }
    const waiter: CodevalancheAgentLiveUserQuestionWaiter = {
      deliver: (answers) => {
        release()
        resolve(answers)
      },
      withdraw: (journal) => {
        release()
        const pending = input.pending()
        if (journal && pending?.requestId === identity.requestId && pending.status === "waiting") {
          input.append("user_question.cancelled", identity)
        }
        reject(new Error("ask_user_question_withdrawn"))
      },
    }
    const onAbort = () => waiter.withdraw(true)
    waiters.set(key, waiter)
    question.signal.addEventListener("abort", onAbort, { once: true })
  })
}

/** The person's answer reached the turn that waits for it (true), or nobody waits in this process (false). */
export function deliverCodevalancheAgentLiveUserQuestionAnswer(input: {
  runId: string | null
  requestId: string
  answers: CodevalancheAgentUserQuestionAnswers
}): boolean {
  const waiter = input.runId ? liveUserQuestionWaiters().get(liveUserQuestionKey(input.runId, input.requestId)) : undefined
  if (!waiter) return false
  waiter.deliver(cloneUserQuestionAnswers(input.answers))
  return true
}

/** A cancel withdrew the question: the waiting turn hears it (true); the caller journals the cancellation. */
export function withdrawCodevalancheAgentLiveUserQuestion(input: { runId: string | null; requestId: string }): boolean {
  const waiter = input.runId ? liveUserQuestionWaiters().get(liveUserQuestionKey(input.runId, input.requestId)) : undefined
  if (!waiter) return false
  waiter.withdraw(false)
  return true
}
