import assert from "node:assert/strict"
import test from "node:test"
import { parseCodevalancheAgentEventLine } from "../../lib/agent/codevalancheAgentDurableEventLogFileUtils.ts"
import { foldCodevalancheAgentRunSteps, parseCodevalancheAgentRunStepsSnapshot } from "../../lib/agent/codevalancheAgentRunSteps.ts"

const runId = "run_fixture"
const identity = { requestId: "question_fixture", toolCallId: "tool_fixture", providerId: "external-agent" }

function questionEvent(seq: number, kind: string, payload: object) {
  return parseCodevalancheAgentEventLine(JSON.stringify({
    v: 1, runId, seq, ts: `2026-01-01T00:00:0${seq}.000Z`, kind, payloadV: 1, payload: { ...identity, ...payload },
  }), seq)
}

const options = Array.from({ length: 20 }, (_, i) => ({ id: `option_${i + 1}`, label: `Choice ${i + 1}` }))
const labels = options.map(option => option.label)
const allAnswers = [...labels, "Other"]

for (const [label, multiSelect, choice, expected] of [
  ["last option", false, { selectedOptionIds: ["option_20"] }, ["Choice 20"]],
  ["all options and free text", true, { selectedOptionIds: options.map(option => option.id), freeText: "Other" }, allAnswers],
] as const) {
  test(`1.1.90 question history shows the recorded ${label} from the original events`, () => {
    const questions = [{ id: "question_1", prompt: "Choose", multiSelect, allowOther: true, options }]
    const events = [
      questionEvent(4, "user_question.requested", { questions, expiresAt: "2125-12-08T00:00:04.000Z" }),
      questionEvent(5, "user_question.answered", { answers: { question_1: choice } }),
    ]
    const snapshot = foldCodevalancheAgentRunSteps(events)
    const rows = snapshot.steps.filter(step => step.kind === "question")
    assert.equal(rows.length, 1)
    assert.equal(rows[0].status, "done")
    assert.deepEqual(rows[0].questions, [{ prompt: "Choose", options: labels, answer: expected }])
  })
}

// Independent read of a complete projection. Never reconstruct choices from a truncated snapshot.
test("a full v1 question step retains all labels and the free text after the final selection", () => {
  const questions = [{ prompt: "Choose", options: labels, answer: allAnswers }]
  const snapshot = parseCodevalancheAgentRunStepsSnapshot({
    format: "codevalanche.agent_run_steps.v1", runId,
    steps: [{ id: "question:question_fixture", kind: "question", status: "done", label: "Choose", questions: structuredClone(questions) }],
    totalStepCount: 1, omittedStepCount: 0, settled: false, narration: [], omittedNarrationCount: 0,
  })
  assert.ok(snapshot)
  assert.equal(snapshot.steps.length, 1)
  assert.deepEqual(snapshot.steps[0].questions, questions)
})
