import { operationContracts } from "../generated/contracts/agent-actions/index.ts"
import type { CodevalancheAgentRunStepQuestion } from "./codevalancheAgentRunStepModel.ts"

/**
 * Pure readers of the harness items the steps fold (`codevalancheAgentRunSteps.ts`)
 * reads, kept beside it so the fold stays under its size ceiling. Nothing here
 * redacts: the fold presents what these return through its own redaction.
 */

/** Lane D3: the text of a Codex `userMessage` item's content. */
export function readCodevalancheCodexUserMessageText(content: unknown): string {
  if (!Array.isArray(content)) return ""
  return content
    .map((part) => isRecord(part) && part.type === "text" && typeof part.text === "string" ? part.text : "")
    .filter(Boolean)
    .join("\n")
    .trim()
}

export function normalizeCodevalancheCodexItemStatus(value: unknown): "running" | "done" | "failed" | null {
  const status = typeof value === "string" ? value.trim().replace(/[\s_-]+/gu, "").toLowerCase() : ""
  if (!status) return null
  if (status === "inprogress" || status === "started" || status === "pending") return "running"
  if (status === "completed" || status === "success" || status === "succeeded") return "done"
  if (status === "failed" || status === "declined" || status === "error" || status === "cancelled") return "failed"
  return null
}

/**
 * 13 Oct 2026 (lane A, owner: "keep the question, its options and the chosen
 * answer"): what a question step asked and what the person answered, raw, as
 * `user_question.requested` and `user_question.answered` carried them. The row
 * used to keep only the first question's words, so a finished turn could not
 * say which option was chosen.
 */
export type CodevalancheAgentRunQuestionRecord = {
  questions: Array<{ id: string; prompt: string; options: Array<{ id: string; label: string }> }>
  answers: Record<string, { selectedOptionIds: string[]; freeText: string }> | null
}

const MAX_QUESTIONS = 4
export const RUN_QUESTION_OPTIONS: { readonly value: number; readonly unit: "items" } =
  operationContracts["runs.question"].policy.limits.questionOptions

/** The questions of a `user_question.requested` payload, and the row's label (the first one's words). */
export function readCodevalancheAgentRunQuestion(value: unknown): { label: string; record: CodevalancheAgentRunQuestionRecord } {
  const questions = (Array.isArray(value) ? value : []).filter(isRecord).slice(0, MAX_QUESTIONS).map((question, index) => ({
    id: readText(question.id) || String(index),
    prompt: readText(question.prompt) || readText(question.header),
    options: (Array.isArray(question.options) ? question.options : []).filter(isRecord).slice(0, RUN_QUESTION_OPTIONS.value)
      .map((option) => ({ id: readText(option.id), label: readText(option.label) }))
      .filter((option) => option.label),
  }))
  return { label: questions[0]?.prompt ?? "", record: { questions, answers: null } }
}

/** The answers of a `user_question.answered` payload, by question id. */
export function readCodevalancheAgentRunQuestionAnswers(value: unknown): CodevalancheAgentRunQuestionRecord["answers"] {
  if (!isRecord(value)) return null
  const answers: NonNullable<CodevalancheAgentRunQuestionRecord["answers"]> = {}
  for (const [questionId, answer] of Object.entries(value)) {
    if (!isRecord(answer)) continue
    answers[questionId] = {
      selectedOptionIds: (Array.isArray(answer.selectedOptionIds) ? answer.selectedOptionIds : []).filter((id): id is string => typeof id === "string"),
      freeText: typeof answer.freeText === "string" ? answer.freeText.trim() : "",
    }
  }
  return answers
}

/** The question step as a row carries it; every word passes `present` (the fold's label redaction). */
export function presentCodevalancheAgentRunQuestion(
  record: CodevalancheAgentRunQuestionRecord,
  present: (text: string) => string,
): CodevalancheAgentRunStepQuestion[] {
  return record.questions.map((question) => {
    const answer = record.answers?.[question.id] ?? null
    const chosen = answer
      ? [
        ...question.options.filter((option) => answer.selectedOptionIds.includes(option.id)).map((option) => present(option.label)),
        ...(answer.freeText ? [present(answer.freeText)] : []),
      ].filter(Boolean)
      : null
    return {
      prompt: present(question.prompt),
      options: question.options.map((option) => present(option.label)).filter(Boolean),
      answer: chosen,
    }
  })
}

function readText(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
