import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import test from "node:test"
import { answerQuestion, operationContracts } from "../../lib/generated/contracts/agent-actions/index.ts"
import {
  buildCodevalancheAgentElicitationContent as build,
  readCodevalancheAgentElicitation as read,
} from "../../lib/agent/codevalancheAgentElicitation.ts"
import {
  isValidUserQuestionAnswers, normalizeUserQuestionInterruption,
} from "../../lib/agent/codevalancheAgentRunOwnerUserQuestion.ts"
import {
  presentCodevalancheAgentRunQuestion, readCodevalancheAgentRunQuestion, readCodevalancheAgentRunQuestionAnswers,
} from "../../lib/agent/codevalancheAgentRunItemReaders.ts"
import { CODEVALANCHE_AGENT_RUN_STEPS_FORMAT } from "../../lib/agent/codevalancheAgentRunStepModel.ts"
import { parseCodevalancheAgentRunStepsSnapshot } from "../../lib/agent/codevalancheAgentRunStepsWire.ts"
import { corpus } from "./agent-action-corpus.mjs"

const local = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8")
const policy = JSON.parse(local("contracts/agent-actions.json")).operations["runs.question"].policy
const { values, limits } = policy
const base = { id: "envelope", requestId: "question" }
const prepare = (elicitation, overrides = {}) =>
  JSON.parse(answerQuestion.prepare("run", { ...base, elicitation, ...overrides }).body)
const card = fields => read({ requestId: base.requestId, serverName: "Example", mode: "form", fields })
const form = content => ({ action: "accept", content })

test("the emitted question request follows the exported vocabulary and both scalar id bounds", () => {
  assert.deepEqual(operationContracts["runs.question"].policy, policy)
  const { id, elicitation } = policy.schemas.request.properties
  assert.deepEqual(elicitation.properties.action.enum, values.elicitationActions)
  for (const action of values.elicitationActions) {
    assert.deepEqual(prepare({ action }), { ...base, elicitation: { action } })
  }
  assert.throws(() => prepare({ action: "unknown" }), /Invalid question request/u)
  const stringId = id.anyOf.find(rule => rule.type === "string")
  assert.equal(stringId.maxLength, limits.id.value)
  assert.equal(stringId.unit ?? "unicodeScalars", limits.id.unit)
  for (const key of ["id", "runId"]) {
    assert.equal(limits[key].unit, "unicodeScalars")
    const exact = "😀".repeat(limits[key].value)
    const request = { ...base, answers: { choice: { freeText: "sample" } } }
    const send = value => answerQuestion.prepare(key === "runId" ? value : "run",
      key === "id" ? { ...request, id: value } : request)
    assert.equal(JSON.parse(send(exact).body).id, key === "id" ? exact : request.id)
    assert.throws(() => send(exact + "x"), key === "id" ? /Invalid question request/u : /Invalid run id/u)
  }
})

test("format witnesses pass through the card reader before serialization of accepted content", () => {
  const seen = new Set()
  for (const row of corpus().filter(item => item.id.startsWith("mcp/format/"))) {
    const { fields, content } = row.input
    const parsed = card(fields)
    assert.equal(parsed?.unsupported, false, row.id)
    assert.deepEqual(parsed.fields, fields, row.id)
    const built = build(parsed.fields, content)
    assert.deepEqual(built, build(fields, content), row.id)
    const [{ format, name }] = fields
    assert.ok(values.elicitationFormats.includes(format), row.id)
    assert.ok(["accept", "reject", "compare"].includes(row.formatVerdict), row.id)
    if (row.formatVerdict !== "compare") {
      seen.add(format + "/" + row.formatVerdict)
      assert.equal(built.ok, row.formatVerdict === "accept", row.id)
    }
    if (!built.ok) {
      assert.equal(built.problem.field, name, row.id)
      continue
    }
    assert.equal(built.content[name], content[name].trim(), row.id)
    assert.deepEqual(prepare(form(built.content)).elicitation, form(built.content), row.id)
  }
  for (const format of values.elicitationFormats) {
    for (const verdict of ["accept", "reject"]) assert.ok(seen.has(format + "/" + verdict), format)
  }
})

test("card and generated request agree on prepared text at the same per-field scalar boundary", () => {
  const limit = limits.elicitationInput
  assert.equal(limit.unit, "unicodeScalars")
  const fields = card([{ name: "item", type: "string", required: true }]).fields
  const exact = "😀".repeat(limit.value)
  const built = build(fields, { item: " " + exact + " " })
  assert.deepEqual(built, { ok: true, content: { item: exact } })
  assert.deepEqual(prepare(form(built.content)).elicitation.content, { item: exact })
  for (const item of [exact + "a", " " + exact + " "]) {
    assert.throws(() => prepare(form({ item })), /Invalid question request/u)
  }
  assert.deepEqual(build(fields, { item: exact + "a" }), { ok: false, problem: { field: "item", rule: "invalid" } })
  const limited = card([{ name: "item", type: "string", required: true, maxLength: 1 }]).fields
  assert.deepEqual(build(limited, { item: "a😀" }), { ok: false, problem: { field: "item", rule: "maxLength" } })
  assert.deepEqual(build(fields, { item: "a😀" }), { ok: true, content: { item: "a😀" } })
})

test("field name bytes and field count are checked before building a request", () => {
  const count = limits.elicitationFields
  const name = limits.elicitationFieldName
  assert.equal(count.unit, "items")
  assert.equal(name.unit, "bytes")
  const key = "é".repeat(Math.floor(name.value / 2)) + "x".repeat(name.value % 2)
  assert.equal(Buffer.byteLength(key), name.value)
  const fields = Array.from({ length: count.value }, (_, i) =>
    ({ name: i === 0 ? key : "field" + i, type: "string", required: true }))
  const valid = card(fields)
  assert.equal(valid?.unsupported, false)
  const content = Object.fromEntries(fields.map(field => [field.name, "sample"]))
  const built = build(valid.fields, content)
  assert.deepEqual(built, { ok: true, content })
  assert.deepEqual(prepare(form(built.content)).elicitation.content, content)
  assert.equal(card([...fields, { ...fields[0], name: "extra" }])?.unsupported, true)
  assert.equal(card([{ ...fields[0], name: key + "x" }])?.unsupported, true)
})

// Isolate each changed export in a new module instance. The normal imports above remain intact.
async function isolatedCard(key, replacement) {
  const localPolicy = structuredClone(policy)
  localPolicy.values[key] = [replacement]
  const source = local("lib/agent/codevalancheAgentElicitation.ts")
  const binding = 'import { operationContracts } from "../generated/contracts/agent-actions/index.ts"'
  assert.equal(source.split(binding).length, 2)
  const data = { "runs.question": { policy: localPolicy } }
  const code = stripTypeScriptTypes(source.replace(binding, () => "const operationContracts = " + JSON.stringify(data)))
  return import("data:text/javascript;base64," + Buffer.from(code).toString("base64"))
}

test("each exported expression changes only its own form decision", async () => {
  const cases = [
    ["elicitationEmailPattern", "email", "a@example.invalid"],
    ["elicitationDatePattern", "date", "2024-02-29"],
    ["elicitationDateTimePattern", "date-time", "2024-02-29T10:00:00Z"],
  ]
  for (const [key] of cases) {
    const changed = await isolatedCard(key, "^never$")
    for (const [other, format, item] of cases) {
      const fields = [{ name: "item", type: "string", required: true, format }]
      const valid = { ok: true, content: { item } }
      assert.deepEqual(build(fields, { item }), valid)
      const result = changed.buildCodevalancheAgentElicitationContent(fields, { item })
      assert.deepEqual(result, key === other ? { ok: false, problem: { field: "item", rule: "invalid" } } : valid)
    }
  }
})

test("all admitted questions and choices survive owner, serialized answer and history", () => {
  assert.equal(limits.questions.unit, "items")
  assert.equal(limits.questionOptions.unit, "items")
  const options = Array.from({ length: limits.questionOptions.value }, (_, i) => ({ id: "o" + i, label: "Choice " + i }))
  const questions = Array.from({ length: limits.questions.value }, (_, i) => ({
    id: "q" + i, prompt: "Choose " + i, multiSelect: true, allowOther: true, options,
  }))
  const normalize = items => normalizeUserQuestionInterruption({
    result: { ok: true, interruption: { request: { requestId: base.requestId, questions: items } } },
    toolCallId: "tool", providerId: "fixture", now: "2026-01-01T00:00:00.000Z",
  })
  const admitted = normalize(questions)
  assert.deepEqual(admitted.questions, questions)
  const extra = { ...questions[0], id: "extra" }
  assert.throws(() => normalize([...questions, extra]), /ask_user_question_request_invalid/u)
  assert.throws(() => normalize([{ ...extra, options: [...options, { id: "extra", label: "Extra" }] }]),
    /ask_user_question_request_invalid/u)
  const answers = Object.fromEntries(questions.map(q => [q.id, {
    selectedOptionIds: options.map(o => o.id).reverse(), freeText: "Other",
  }]))
  const body = JSON.parse(answerQuestion.prepare("run", { ...base, answers }).body)
  assert.deepEqual(body.answers, answers)
  assert.ok(isValidUserQuestionAnswers(admitted.questions, body.answers))
  const { record } = readCodevalancheAgentRunQuestion([...admitted.questions, extra])
  record.answers = readCodevalancheAgentRunQuestionAnswers(body.answers)
  const labels = options.map(o => o.label)
  const expected = questions.map(q => ({ prompt: q.prompt, options: labels, answer: [...labels, "Other"] }))
  const rows = presentCodevalancheAgentRunQuestion(record, text => text)
  assert.deepEqual(rows, expected)
  const snapshot = parseCodevalancheAgentRunStepsSnapshot({
    format: CODEVALANCHE_AGENT_RUN_STEPS_FORMAT, runId: "run",
    steps: [{ id: "question:question", kind: "question", status: "done", questions: [...rows, rows[0]] }],
  })
  assert.deepEqual(snapshot?.steps[0]?.questions, expected)
})
