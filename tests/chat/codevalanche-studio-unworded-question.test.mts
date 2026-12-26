import assert from "node:assert/strict"
import test from "node:test"
import { normalizeUserQuestionInterruption } from "../../lib/agent/codevalancheAgentRunOwnerUserQuestion.ts"
import type { CodevalancheAgentUserQuestion } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { buildCodevalancheUserQuestionAnswerText } from "../../lib/desktop/codevalancheUserQuestionAnswerText.ts"
import { readCodevalancheUserQuestionPrompt } from "../../app/studio/_components/codevalancheUserQuestionPrompt.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../../lib/localization/bundles/enStudio.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_RO } from "../../lib/localization/bundles/roStudio.ts"

// ZCode can ask without wording its question; the native runtime sends promptCode "unworded" instead of English.
const unworded: CodevalancheAgentUserQuestion = {
  id: "question_1", prompt: "", promptCode: "unworded", multiSelect: false, allowOther: true,
  options: [{ id: "option_1", label: "Da" }, { id: "option_2", label: "Nu" }],
}
const interruption = (questions: CodevalancheAgentUserQuestion[]) => normalizeUserQuestionInterruption({
  result: { ok: true, interruption: { request: { requestId: "zcode_q1", questions } } } as never,
  toolCallId: "tool_1", providerId: "zcode", now: "2026-12-22T10:00:00.000Z",
})

test("the card accepts a question asked without words only when it carries the unworded code", () => {
  assert.equal(interruption([unworded]).questions[0]!.promptCode, "unworded")
  assert.throws(() => interruption([{ ...unworded, promptCode: undefined }]), /ask_user_question_request_invalid/)
})

test("the card words an unworded question in the person's language and keeps a real prompt as written", () => {
  const ro = (key: "studio.runCard.question.unworded") => CODEVALANCHE_STUDIO_MESSAGES_RO[key]
  assert.equal(readCodevalancheUserQuestionPrompt(unworded, ro), CODEVALANCHE_STUDIO_MESSAGES_RO["studio.runCard.question.unworded"])
  assert.notEqual(CODEVALANCHE_STUDIO_MESSAGES_RO["studio.runCard.question.unworded"], CODEVALANCHE_STUDIO_MESSAGES_EN["studio.runCard.question.unworded"])
  assert.equal(readCodevalancheUserQuestionPrompt({ ...unworded, prompt: "Alegi?" }, ro), "Alegi?")
  assert.equal(readCodevalancheUserQuestionPrompt({ prompt: "" }, ro), "")
})

test("the answer to an unworded question is the chosen value alone", () => {
  const answers = { question_1: { selectedOptionIds: ["option_1"] } }
  assert.equal(buildCodevalancheUserQuestionAnswerText({ requestId: "zcode_q1", questions: [unworded], answers }, "x"), "Da")
  assert.equal(buildCodevalancheUserQuestionAnswerText({ requestId: "zcode_q1", questions: [{ ...unworded, prompt: "Alegi?" }], answers }, "x"), "Alegi?: Da")
})
