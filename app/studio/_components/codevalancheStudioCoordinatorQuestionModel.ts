import type { CodevalancheAgentUserQuestionAnswers, CodevalancheAgentUserQuestionProjection } from "../../../lib/agent/codevalancheAgentWireTypes.ts"
import type { ProjectsOwnerQuestion } from "../../../lib/projects/codevalancheProjectsView.ts"

/**
 * n10 E2.1 (U1a.1, "the form of the existing request cards"): the Coordinator's question to the owner,
 * as the agents' own question card reads it (one question, the options with what each one does, the
 * recommended one marked). The owner chooses, or answers in their own words (B3). Pure.
 */
export function codevalancheStudioCoordinatorQuestionProjection(question: ProjectsOwnerQuestion): CodevalancheAgentUserQuestionProjection {
  const at = typeof question.atMs === "number" ? new Date(question.atMs).toISOString() : ""
  return {
    requestId: question.requestId, toolCallId: question.requestId, providerId: "coordinator", status: "waiting", requestedAt: at, expiresAt: "", answers: null,
    questions: [{ id: "choice", prompt: question.question, multiSelect: false, allowOther: true,
      options: question.options.map((option, index) => ({ id: String(index),
        label: option.label, description: option.consequence, recommended: index === question.recommended })) }],
  }
}

/** What the owner answered, as the engine takes it: the option's index (E2.4), or their own words (B3). */
export function readCodevalancheStudioCoordinatorAnswer(question: ProjectsOwnerQuestion, answers: CodevalancheAgentUserQuestionAnswers): { body: { option: number } | { free: string }; words: string } | null {
  const free = answers.choice?.freeText?.trim()
  if (free) return { body: { free }, words: free }
  const option = Number(answers.choice?.selectedOptionIds?.[0])
  const label = Number.isInteger(option) ? question.options[option]?.label : undefined
  return label === undefined ? null : { body: { option }, words: label }
}

/** The answer that stands, from the question a refused second answer brings back; null when it has none to show. */
export function readCodevalancheStudioAppliedAnswer(value: unknown): "dismissed" | { words: string } | null {
  if (!value || typeof value !== "object") return null
  const question = value as Partial<ProjectsOwnerQuestion>
  if (question.state === "dismissed") return "dismissed"
  if (question.state !== "answered") return null
  const words = question.freeAnswer?.trim() || (typeof question.chosen === "number" ? question.options?.[question.chosen]?.label : undefined)
  return words ? { words } : null
}
