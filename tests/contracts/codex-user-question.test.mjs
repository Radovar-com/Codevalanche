import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { readCodexCliUserQuestion as read } from "../../lib/desktop/codexCliUserQuestion.ts"
import { operationContracts } from "../../lib/generated/contracts/agent-actions/index.ts"

const { questions, questionPrompt, questionHeader, questionOptions, optionLabel, optionDescription } =
  operationContracts["runs.question"].policy.limits
const option = { label: "Yes", description: "Go on" }
const card = (question = {}, count = 1) =>
  read({ itemId: "item", questions: Array.from({ length: count }, () => ({ question: "Continue?", options: [option], ...question })) })
const options = (count, more = {}) => ({ options: Array.from({ length: count }, () => ({ ...option, ...more })) })

test("a Codex question is carried up to the engine's own limits, and not past them", () => {
  assert.equal(card({}, questions.value).questions.length, questions.value)
  assert.equal(card({}, questions.value + 1), null)
  assert.equal(card(options(questionOptions.value)).questions[0].options.length, questionOptions.value)
  assert.equal(card(options(questionOptions.value + 1)), null)
  assert.ok(card({ question: "x".repeat(questionPrompt.value) }))
  assert.equal(card({ question: "x".repeat(questionPrompt.value + 1) }), null)
  assert.ok(card(options(1, { label: "x".repeat(optionLabel.value) })))
  assert.equal(card(options(1, { label: "x".repeat(optionLabel.value + 1) })), null)
  // A header or a description that is too long is left out; the question itself still reaches the person.
  assert.ok(card({ header: "x".repeat(questionHeader.value) }).questions[0].header)
  assert.equal("header" in card({ header: "x".repeat(questionHeader.value + 1) }).questions[0], false)
  assert.ok(card(options(1, { description: "x".repeat(optionDescription.value) })).questions[0].options[0].description)
  assert.equal("description" in card(options(1, { description: "x".repeat(optionDescription.value + 1) })).questions[0].options[0], false)
})

test("the Codex card keeps no copy of the engine's limits", () => {
  const source = readFileSync(new URL("../../lib/desktop/codexCliUserQuestion.ts", import.meta.url), "utf8")
  assert.doesNotMatch(source, /const MAX_|readBoundedText\(raw\w*\.\w+, \d/u)
})
