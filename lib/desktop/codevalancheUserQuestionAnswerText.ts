import { operationContracts } from "../generated/contracts/agent-actions/index.ts"
import { validQuestionId } from "../agent/codevalancheAgentUserQuestionId.ts"
import type { CodevalancheAgentProviderRequest } from "../agent/codevalancheAgentPlatformKernel.ts"

/**
 * #55 (owner, 11 Oct 2026): the person's answer to a model's question, as the
 * next message of the session that asked -- and nothing else.
 *
 * This is the answer to a question whose turn already ended, so no native
 * process is waiting for it when the person gives one: a question no live card
 * could hold open (a Codex `item/tool/requestUserInput` stopped with
 * `turn/interrupt`, a ZCode `interaction/requestUserInput` declined, a Claude
 * Code AskUserQuestion that `claudeCliStdioPermissionPrompt.ts` answered with
 * Claude Code's own "Tool permission request aborted"); the card shows when
 * the turn ends. A question whose card is live is answered inside its turn
 * (#56 Claude `updatedInput.answers`, #104 Codex and ZCode) and never reaches here.
 * What the model receives here is the answer itself: one line per question,
 * "question: chosen labels; own words", in the order the model asked. It used to be wrapped in the app's own words ("Resume
 * the pending AskUserQuestion tool call ... exactly once with these
 * user-authored answers:", "My answers to your questions:"), which the person
 * never saw.
 *
 * Checked against the card: an answer to a question the card does not hold, a
 * choice it does not offer, or an empty answer throws `<prefix>_answer_invalid`;
 * an identity the card could not have carried throws `<prefix>_identity_invalid`.
 */
export function buildCodevalancheUserQuestionAnswerText(
  resume: NonNullable<CodevalancheAgentProviderRequest["userQuestionResume"]>,
  errorPrefix: string,
): string {
  const { limits } = operationContracts["runs.question"].policy
  const answerLimit: { readonly value: number; readonly unit: "utf16" } = limits.renderedAnswer
  const lineLimit: { readonly value: number; readonly unit: "items" } = limits.questions
  if (!validQuestionId(resume.requestId.trim())) {
    throw new Error(`${errorPrefix}_identity_invalid`)
  }
  if (Object.keys(resume.answers).some((id) => !resume.questions.some((question) => question.id === id))) {
    throw new Error(`${errorPrefix}_answer_invalid`)
  }
  const lines = resume.questions.flatMap((question) => {
    const answer = resume.answers[question.id]
    if (!answer) return []
    const selected = (answer.selectedOptionIds || []).map((optionId) => {
      const option = question.options.find((candidate) => candidate.id === optionId)
      if (!option) throw new Error(`${errorPrefix}_answer_invalid`)
      return option.label
    }).join(", ")
    const freeText = answer.freeText?.trim() || ""
    const value = [selected, freeText].filter(Boolean).join("; ")
    if (!value || value.length > answerLimit.value) throw new Error(`${errorPrefix}_answer_invalid`)
    // An unworded question (promptCode "unworded") is answered by its value alone.
    return [question.prompt.trim() ? `${question.prompt}: ${value}` : value]
  })
  if (lines.length === 0 || lines.length > lineLimit.value) throw new Error(`${errorPrefix}_answer_invalid`)
  return lines.join("\n")
}
