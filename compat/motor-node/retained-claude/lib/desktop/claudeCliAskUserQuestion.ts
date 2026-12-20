import type { CodevalancheAgentUserQuestion } from "../../../../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { isRecord } from "./claudeCliRunHelperUtils.ts"
type ClaudeAskUserQuestionRequest = { requestId: string; questions: CodevalancheAgentUserQuestion[] }

/** Every well-formed AskUserQuestion call in one assistant message, in order. */
export function readClaudeAskUserQuestions(content: unknown): ClaudeAskUserQuestionRequest[] {
  if (!Array.isArray(content)) return []
  return content.flatMap((block) => {
    const request = readClaudeAskUserQuestionBlock(block)
    return request ? [request] : []
  })
}

/**
 * One question card for the turn: every question asked, the same question
 * asked again counted once in its latest form, the latest last. The card holds
 * at most 4 (the platform's limit), so the most recent 4 stay. Its id is the
 * latest request's, and the answer names each question by its own words.
 */
export function combineClaudeAskUserQuestions(requests: readonly ClaudeAskUserQuestionRequest[]): ClaudeAskUserQuestionRequest | null {
  const latest = requests.at(-1)
  if (!latest) return null
  const byPrompt = new Map<string, CodevalancheAgentUserQuestion>()
  for (const question of requests.flatMap((request) => request.questions)) {
    byPrompt.delete(question.prompt)
    byPrompt.set(question.prompt, question)
  }
  const questions = [...byPrompt.values()].slice(-4).map((question, index) => ({ ...question, id: `question_${index + 1}` }))
  return { requestId: latest.requestId, questions }
}

export function readClaudeAskUserQuestionBlock(block: unknown): ClaudeAskUserQuestionRequest | null {
  if (!isRecord(block) || block.type !== "tool_use" || block.name !== "AskUserQuestion") return null
  const requestId = readBoundedClaudeChildText(block.id, 160)
  const rawQuestions = isRecord(block.input) && Array.isArray(block.input.questions)
    ? block.input.questions
    : null
  if (!requestId || !rawQuestions || rawQuestions.length === 0 || rawQuestions.length > 4) return null
  const questions: CodevalancheAgentUserQuestion[] = []
  for (const [index, raw] of rawQuestions.entries()) {
    if (!isRecord(raw)) return null
    const prompt = readBoundedClaudeChildText(raw.question, 4_000)
    const header = readBoundedClaudeChildText(raw.header, 160)
    const rawOptions = Array.isArray(raw.options) ? raw.options : []
    if (!prompt || rawOptions.length > 20) return null
    const options = rawOptions.flatMap((rawOption, optionIndex) => {
      if (!isRecord(rawOption)) return []
      const label = readBoundedClaudeChildText(rawOption.label, 500)
      if (!label) return []
      const description = readBoundedClaudeChildText(rawOption.description, 2_000)
      return [{
        id: `option_${optionIndex + 1}`,
        label,
        ...(description ? { description } : {}),
      }]
    })
    if (options.length !== rawOptions.length) return null
    questions.push({
      id: `question_${index + 1}`,
      ...(header ? { header } : {}),
      prompt,
      multiSelect: raw.multiSelect === true,
      allowOther: true,
      options,
    })
  }
  return { requestId, questions }
}

export function readBoundedClaudeChildText(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null
  const normalized = value.trim()
  return normalized && normalized.length <= maxLength ? normalized : null
}
