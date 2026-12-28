import assert from "node:assert/strict"
import test from "node:test"
import type { CodevalancheAgentUserQuestion } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { readCodevalancheUserQuestionPrompt } from "../../app/studio/_components/codevalancheUserQuestionPrompt.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../helpers/localizedTexts.mts"
import { CODEVALANCHE_STUDIO_MESSAGES_RO } from "../helpers/localizedTexts.mts"

// ZCode can ask without wording its question; the native runtime sends promptCode "unworded" instead of English.
const unworded: CodevalancheAgentUserQuestion = {
  id: "question_1", prompt: "", promptCode: "unworded", multiSelect: false, allowOther: true,
  options: [{ id: "option_1", label: "Da" }, { id: "option_2", label: "Nu" }],
}

test("the card words an unworded question in the person's language and keeps a real prompt as written", () => {
  const ro = (key: "studio.runCard.question.unworded") => CODEVALANCHE_STUDIO_MESSAGES_RO[key]
  assert.equal(readCodevalancheUserQuestionPrompt(unworded, ro), CODEVALANCHE_STUDIO_MESSAGES_RO["studio.runCard.question.unworded"])
  assert.notEqual(CODEVALANCHE_STUDIO_MESSAGES_RO["studio.runCard.question.unworded"], CODEVALANCHE_STUDIO_MESSAGES_EN["studio.runCard.question.unworded"])
  assert.equal(readCodevalancheUserQuestionPrompt({ ...unworded, prompt: "Alegi?" }, ro), "Alegi?")
  assert.equal(readCodevalancheUserQuestionPrompt({ prompt: "" }, ro), "")
})
