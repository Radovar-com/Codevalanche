import type {
  CodevalancheAgentProviderRequest,
  CodevalancheAgentUserQuestion,
  CodevalancheAgentUserQuestionAnswers,
} from "../agent/codevalancheAgentPlatformKernel.ts"
import { buildCodevalancheUserQuestionAnswerText } from "./codevalancheUserQuestionAnswerText.ts"
import { operationContracts } from "../generated/contracts/agent-actions/index.ts"
import { isRecord } from "../isRecord.ts"

/**
 * F3 (lot E, lane E4; R3 divergence table): a question the Codex model asks
 * reaches the person as the question card, as a Claude Code question does.
 *
 * Before this the app-server's `item/tool/requestUserInput` was refused with a
 * JSON-RPC error and the turn went on without the person ever seeing it.
 *
 * Measured on the pinned 0.156.1 (lot E / E4 README §2b, probe P-F3): the
 * request carries `{threadId, turnId, itemId, questions: [{id, header,
 * question, isOther, isSecret, options: [{label, description}] | null}],
 * isBlocking, autoResolutionMs}`.
 *
 * #104 (owner, 11 Oct 2026): where the run can hold a question open (a live
 * question card), the provider answers it INSIDE the turn that asked, as Codex's
 * own TUI does (`buildCodexCliUserQuestionResponse`), and the turn goes on; the
 * app-server's own `serverRequest/resolved` withdraws the card. Otherwise it
 * stops the turn (`turn/interrupt`), which the app-server resolves itself
 * (`serverRequest/resolved`, then `turn/completed` `interrupted`), and the next
 * turn -- the person's answer, built below -- continues the same thread.
 */

export type CodexCliRelayedQuestions = {
  readonly requestId: string
  readonly questions: CodevalancheAgentUserQuestion[]
}

// The engine admits the card under these limits (`questions.rs`).
const limits = operationContracts["runs.question"].policy.limits

/**
 * The card for one `item/tool/requestUserInput`, in the shape the Claude
 * collector builds (`question_N` / `option_N` ids, one choice per question).
 * Null for a request the card cannot carry faithfully: no questions, more than
 * four, a question with no words, too many options, or a SECRET question — a
 * secret answer would be written into the run's journal, so it is refused as
 * before.
 */
export function readCodexCliUserQuestion(params: unknown): CodexCliRelayedQuestions | null {
  if (!isRecord(params) || !Array.isArray(params.questions)) return null
  const itemId = readBoundedText(params.itemId, 150)
  const requestId = itemId ? `codex_${itemId.replace(/[^A-Za-z0-9_-]/gu, "_")}` : null
  if (!requestId) return null
  const rawQuestions = params.questions
  if (rawQuestions.length === 0 || rawQuestions.length > limits.questions.value) return null
  const questions: CodevalancheAgentUserQuestion[] = []
  for (const [index, raw] of rawQuestions.entries()) {
    if (!isRecord(raw) || raw.isSecret === true) return null
    const prompt = readBoundedText(raw.question, limits.questionPrompt.value)
    const header = readBoundedText(raw.header, limits.questionHeader.value)
    const rawOptions = Array.isArray(raw.options) ? raw.options : []
    if (!prompt || rawOptions.length > limits.questionOptions.value) return null
    const options = rawOptions.flatMap((rawOption, optionIndex) => {
      if (!isRecord(rawOption)) return []
      const label = readBoundedText(rawOption.label, limits.optionLabel.value)
      if (!label) return []
      const description = readBoundedText(rawOption.description, limits.optionDescription.value)
      return [{ id: `option_${optionIndex + 1}`, label, ...(description ? { description } : {}) }]
    })
    if (options.length !== rawOptions.length) return null
    questions.push({
      id: `question_${index + 1}`,
      ...(header ? { header } : {}),
      prompt,
      multiSelect: false,
      // Codex's own "other" choice, and a question with no options at all, take
      // the person's own words.
      allowOther: raw.isOther === true || options.length === 0,
      options,
    })
  }
  return { requestId, questions }
}

/**
 * #104: the reply to `item/tool/requestUserInput` inside its turn, in the
 * pinned 0.156.1's shape (`ToolRequestUserInputResponse`: `{ answers: {
 * [question.id]: { answers: string[] } } }`), keyed by Codex's OWN question ids
 * (the card's `question_N` is the N-th native question). Each answer is what
 * Codex's TUI submits: the chosen option's label, then the person's own words as
 * `user_note: <words>` (the TUI's request_user_input module, 0.156.1 binary
 * text). Nothing of Codevalanche's is added (#55).
 */
export function buildCodexCliUserQuestionResponse(
  params: unknown,
  question: CodexCliRelayedQuestions,
  answers: CodevalancheAgentUserQuestionAnswers,
): { answers: Record<string, { answers: string[] }> } {
  const raw = isRecord(params) && Array.isArray(params.questions) ? params.questions : []
  const reply: Record<string, { answers: string[] }> = {}
  question.questions.forEach((card, index) => {
    const native = raw[index]
    const nativeId = isRecord(native) && typeof native.id === "string" ? native.id : null
    const answer = answers[card.id]
    if (!nativeId || !answer) return
    const labels = (answer.selectedOptionIds ?? []).flatMap((id) => card.options.find((option) => option.id === id)?.label ?? [])
    const note = answer.freeText?.trim()
    reply[nativeId] = { answers: [...labels, ...(note ? [`user_note: ${note}`] : [])] }
  })
  return { answers: reply }
}

/**
 * The next turn's text: the person's answers, one line per question
 * ("question: chosen labels; own words"), checked against the card exactly as
 * Claude's resume prompt is. Throws on an answer the card does not hold.
 * #55 (owner, 11 Oct 2026): the answers alone; the "My answers to your
 * questions:" header was the app's, not the person's.
 */
export function buildCodexCliUserQuestionAnswerText(
  resume: NonNullable<CodevalancheAgentProviderRequest["userQuestionResume"]>,
): string {
  return buildCodevalancheUserQuestionAnswerText(resume, "codex_cli_question_resume")
}

function readBoundedText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null
  const text = value.trim()
  return text && text.length <= max ? text : null
}

