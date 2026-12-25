import assert from "node:assert/strict"
import test from "node:test"
import { validateCodevalancheAgentEventLog, type CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { replayCodevalancheAgentRunState } from "../../lib/agent/codevalancheAgentRunStateReducer.ts"
import { buildCodevalancheAgentStudioProjection } from "../../lib/agent/codevalancheAgentStudioProjection.ts"
import { buildCodevalancheResponseTimelineParts } from "../../app/studio/_components/codevalancheResponseTimelineModel.ts"

const tool = { toolCallId: "external_run", capabilityId: "external_agent.run", providerId: "external-agent" }
const asked = (requestId: string, toolCallId = tool.toolCallId) => ["user_question.requested", { requestId, toolCallId, providerId: tool.providerId,
  questions: [{ id: "q1", prompt: `Prompt of ${requestId}`, multiSelect: false, allowOther: true, options: [{ id: "a", label: "One" }, { id: "b", label: "Two" }] }] }] as const
const settled = (kind: "answered" | "resume_started" | "cancelled", requestId: string) => [`user_question.${kind}`, { requestId, toolCallId: tool.toolCallId, providerId: tool.providerId,
  ...(kind === "answered" ? { answers: { q1: { selectedOptionIds: ["a"] } } } : {}) }] as const
const journal = (...rest: ReadonlyArray<readonly [string, unknown]>) => ([
  ["run.started", { actor: { id: "fixture-user", kind: "local_user" }, workspace: { id: "fixture-workspace", rootRef: "fixture" }, permissionSnapshot: [] }],
  ["tool.requested", { ...tool, input: {}, cancelPolicy: "boundary_only" }],
  ...rest,
] as const).map(([kind, payload], index) => ({ v: 1, runId: "run_two_questions", seq: index + 1, kind, payloadV: 1, ts: `2026-10-28T13:00:0${index}.000Z`, payload })) as CodevalancheAgentEvent[]
const questionErrors = (events: CodevalancheAgentEvent[]) => validateCodevalancheAgentEventLog(events).errors.filter((error) => error.startsWith("user_question"))
const onScreen = (events: CodevalancheAgentEvent[]) => buildCodevalancheResponseTimelineParts({
  projection: buildCodevalancheAgentStudioProjection({ state: replayCodevalancheAgentRunState(events), events }),
  runHistory: [], isRunningAgent: true, runningMode: "write", runningStatusLabel: "", runningElapsedMs: 0, showLiveStatus: true,
  runningReviewCompare: null, workspaceRevisionNotice: null,
}).filter((part) => part.kind === "provider-question").map((part) => part.id)

test("two questions one turn asks at once come up in its chat one at a time, the oldest first", () => {
  const both = journal(asked("q_1"), asked("q_2"))
  assert.deepEqual(questionErrors(both), [])
  assert.deepEqual(onScreen(both), ["provider-question:q_1"])
  assert.deepEqual(replayCodevalancheAgentRunState(both).queuedUserQuestions?.map((question) => question.requestId), ["q_2"])

  const first = journal(asked("q_1"), asked("q_2"), settled("answered", "q_1"), settled("resume_started", "q_1"))
  assert.deepEqual(questionErrors(first), [])
  assert.deepEqual(onScreen(first), ["provider-question:q_2"])
  assert.equal(replayCodevalancheAgentRunState(first).status, "waiting_user_input")

  const all = journal(asked("q_1"), asked("q_2"), settled("answered", "q_1"), settled("resume_started", "q_1"), settled("answered", "q_2"), settled("resume_started", "q_2"))
  assert.deepEqual(questionErrors(all), [])
  assert.deepEqual(onScreen(all), [])
  assert.equal(replayCodevalancheAgentRunState(all).status, "running")
})

test("the end of the second question leaves the first on screen", () => {
  const events = journal(asked("q_1"), asked("q_2"), settled("cancelled", "q_2"))
  assert.deepEqual(questionErrors(events), [])
  assert.deepEqual(onScreen(events), ["provider-question:q_1"])
  assert.equal(replayCodevalancheAgentRunState(events).queuedUserQuestions, undefined)
})

test("a second question is taken only under its own id, on the same tool call", () => {
  assert.equal(questionErrors(journal(asked("q_1"), asked("q_1"))).length, 1)
  assert.equal(questionErrors(journal(asked("q_1"), asked("q_2"), asked("q_2"))).length, 1)
  assert.equal(questionErrors(journal(["tool.requested", { ...tool, toolCallId: "other", input: {}, cancelPolicy: "boundary_only" }], asked("q_1"), asked("q_2", "other"))).length, 1)
  assert.equal(questionErrors(journal(asked("q_1"), asked("q_2"), settled("resume_started", "q_2"))).length, 1)
})
