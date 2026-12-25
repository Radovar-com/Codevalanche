import assert from "node:assert/strict"
import test from "node:test"
import { parseCodevalancheAgentEventLine } from "../../lib/agent/codevalancheAgentDurableEventLogFileUtils.ts"
import { validateCodevalancheAgentEventLog } from "../../lib/agent/codevalancheAgentEventLogValidation.ts"
import { replayCodevalancheAgentRun } from "../../lib/agent/codevalancheAgentRunReplay.ts"
import { reduceCodevalancheAgentRunState } from "../../lib/agent/codevalancheAgentRunStateReducer.ts"

// Historical event envelopes, independent of the current form and choice builders.
const runId = "run_fixture"
const tool = { toolCallId: "tool_fixture", providerId: "external-agent", capabilityId: "external_agent.run" }

function questionJournal(requestId: string, request: object, answers: object) {
  const identity = { requestId, toolCallId: tool.toolCallId, providerId: tool.providerId }
  const rows = [
    ["run.started", { actor: { id: "fixture", kind: "local_user" }, workspace: { id: "fixture" }, permissionSnapshot: [] }],
    ["tool.requested", { ...tool, input: {}, cancelPolicy: "boundary_only" }],
    ["tool.started", tool],
    ["user_question.requested", { ...identity, expiresAt: "2125-12-08T00:00:03.000Z", ...request }],
    ["user_question.answered", { ...identity, answers }],
  ]
  const events = rows.map(([kind, payload], index) => parseCodevalancheAgentEventLine(JSON.stringify({
    v: 1, runId, seq: index + 1, ts: `2026-01-01T00:00:0${index}.000Z`, kind, payloadV: 1, payload,
  }), index + 1))
  assert.deepEqual(validateCodevalancheAgentEventLog(events), { ok: true, errors: [] })
  return events
}

const requestId = "codex_elicitation_7"
const baseCard = { requestId, harnessId: "codex", serverName: "fixture", message: "Choose" }
const form = { ...baseCard, mode: "form", fields: [{ name: "choice", required: true, type: "string" }] }
const link = { ...baseCard, mode: "url", url: "https://example.invalid/fixture" }
const fallback = { id: "question_1", prompt: "Choose", multiSelect: false, allowOther: true, options: [] }

for (const [label, elicitation, answers] of [
  ["declined form", form, { action: "decline", content: null }],
  ["cancelled form", form, { action: "cancel", content: null }],
  ["accepted link", link, { action: "accept", content: null }],
  ["accepted form", form, { action: "accept", content: { choice: "First" } }],
] as const) {
  test(`1.1.90 replay preserves the exact ${label} answer at the journal head`, () => {
    const events = questionJournal(requestId, { questions: [fallback], elicitation }, answers)
    const before = structuredClone(events)
    const waiting = replayCodevalancheAgentRun(events.slice(0, -1))
    assert.equal(waiting.pendingUserQuestion?.status, "waiting")
    assert.equal(waiting.pendingUserQuestion?.answers, null)
    const incremental = reduceCodevalancheAgentRunState(waiting, events[4])
    assert.deepEqual(incremental.pendingUserQuestion?.answers, answers)
    const reopened = replayCodevalancheAgentRun(events)
    assert.equal(reopened.pendingUserQuestion?.status, "answered")
    assert.deepEqual(reopened.pendingUserQuestion?.elicitation, elicitation)
    assert.deepEqual(reopened.pendingUserQuestion?.answers, answers)
    assert.deepEqual(reopened, incremental)
    assert.notEqual(reopened.pendingUserQuestion?.answers, incremental.pendingUserQuestion?.answers)
    if (answers.content !== null) {
      assert.notEqual(reopened.pendingUserQuestion?.answers?.content, incremental.pendingUserQuestion?.answers?.content)
    }
    assert.deepEqual(events, before)
  })
}

test("1.1.90 ordinary free text keeps its null selection and extension on replay", () => {
  const answers = { question_1: { selectedOptionIds: null, freeText: "Other", extension: 42 } }
  const events = questionJournal("question_fixture", { questions: [fallback] }, answers)
  const state = replayCodevalancheAgentRun(events)
  assert.equal(state.pendingUserQuestion?.status, "answered")
  assert.deepEqual(state.pendingUserQuestion?.answers, answers)
})

test("a replayed selection can be changed without mutating the original journal", () => {
  const ordinary = { ...fallback, options: [{ id: "first", label: "First" }] }
  const events = questionJournal("question_fixture", { questions: [ordinary] }, {
    question_1: { selectedOptionIds: ["first"] },
  })
  const before = structuredClone(events)
  const ids = replayCodevalancheAgentRun(events).pendingUserQuestion?.answers?.question_1?.selectedOptionIds
  assert.ok(ids)
  assert.deepEqual(ids, ["first"])
  ids.push("second")
  assert.deepEqual(events, before)
})

test("a queued form response keeps its original action when another question is still waiting", () => {
  const events = questionJournal(requestId, { questions: [fallback], elicitation: form }, { action: "cancel", content: null })
  const other = parseCodevalancheAgentEventLine(JSON.stringify({
    v: 1, runId, seq: 4, ts: "2026-01-01T00:00:03.000Z", kind: "user_question.requested", payloadV: 1,
    payload: {
      requestId: "question_first", toolCallId: tool.toolCallId, providerId: tool.providerId,
      expiresAt: "2125-12-08T00:00:03.000Z", questions: [fallback],
    },
  }), 4)
  const combined = [...events.slice(0, 3), other, ...events.slice(3).map(event => ({ ...event, seq: event.seq + 1 }))]
  assert.deepEqual(validateCodevalancheAgentEventLog(combined), { ok: true, errors: [] })
  const state = replayCodevalancheAgentRun(combined)
  assert.equal(state.pendingUserQuestion?.requestId, "question_first")
  assert.equal(state.pendingUserQuestion?.status, "waiting")
  assert.equal(state.queuedUserQuestions?.length, 1)
  assert.equal(state.queuedUserQuestions?.[0].requestId, requestId)
  assert.equal(state.queuedUserQuestions?.[0].status, "answered")
  assert.deepEqual(state.queuedUserQuestions?.[0].answers, { action: "cancel", content: null })
})
