import type { CodevalancheAgentUserQuestionAnswers, CodevalancheAgentUserQuestionProjection } from "../../../lib/agent/codevalancheAgentWireTypes.ts"
import type { ProjectsOwnerQuestion } from "../../../lib/projects/codevalancheProjectsView.ts"

/**
 * n10 E2.1 (U1a.1, "the form of the existing request cards"): the Coordinator's question to the owner,
 * as the agents' own question card reads it (one question, the options with what each one does). Only a
 * choice on the card answers it (E2.3, E2.4): no free text that could read as another answer. The recommended option carries the word, so it is marked in the button and in
 * the list of what happens. Pure.
 */
export function codevalancheStudioCoordinatorQuestionProjection(question: ProjectsOwnerQuestion, recommendedWord: string): CodevalancheAgentUserQuestionProjection {
  const at = typeof question.atMs === "number" ? new Date(question.atMs).toISOString() : ""
  return {
    requestId: question.requestId, toolCallId: question.requestId, providerId: "coordinator", status: "waiting", requestedAt: at, expiresAt: "", answers: null,
    questions: [{ id: "choice", prompt: question.question, multiSelect: false, allowOther: false,
      options: question.options.map((option, index) => ({ id: String(index),
        label: index === question.recommended ? `${option.label} · ${recommendedWord}` : option.label, description: option.consequence })) }],
  }
}

/** What the owner chose, as the engine takes it (E2.4): the option's index. */
export function readCodevalancheStudioCoordinatorAnswer(question: ProjectsOwnerQuestion, answers: CodevalancheAgentUserQuestionAnswers): { body: { option: number }; words: string } | null {
  const option = Number(answers.choice?.selectedOptionIds?.[0])
  const label = Number.isInteger(option) ? question.options[option]?.label : undefined
  return label === undefined ? null : { body: { option }, words: label }
}
