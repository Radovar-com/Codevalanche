import assert from "node:assert/strict"
import test from "node:test"
import { readCodevalancheRunTasks, selectCodevalancheConversationTaskList, shouldShowCodevalancheConversationTasks } from "../../lib/agent/codevalancheConversationTasks.ts"
import { formatCodevalancheAgentPlanEnvelope } from "../../lib/agent/codevalancheAgentPlanEnvelope.ts"
import { parseCodevalancheAgentRunHistoryResponse } from "../../lib/agent/codevalancheAgentProtocolParsers.ts"
import { buildCodevalancheStudioComposerBannerStack } from "../../app/studio/_components/codevalancheStudioComposerBannerStackModel.ts"

const plan = (steps: Array<[string, string, "pending" | "in_progress" | "done"]>) => formatCodevalancheAgentPlanEnvelope({
  source: "claude_cli", planId: "p", steps: steps.map(([id, title, state]) => ({ id, title, state })),
  currentStepId: steps.find(step => step[2] === "in_progress")?.[0] ?? null, activity: null, updatedAt: "2026-11-21T10:00:00.000Z",
})
const stdout = (seq: number, chunk: string) => ({ v: 1, runId: "r1", seq, ts: "2026-11-21T10:00:00.000Z", kind: "tool.stdout", payloadV: 1, payload: { toolCallId: "t", chunk } }) as never

test("f64: a run leaves its last task list (TodoWrite / Codex plan) for the conversation, redacted", () => {
  const events = [
    stdout(1, plan([["a", "Read the code", "in_progress"], ["b", "Fix it", "pending"]])),
    stdout(2, "plain output that mentions nothing"),
    stdout(3, plan([["a", "Read the code", "done"], ["b", "Set TOKEN=abc123", "in_progress"]])),
    stdout(4, formatCodevalancheAgentPlanEnvelope({ source: "claude_cli", planId: "p", steps: [], currentStepId: null, activity: { kind: "thinking" }, updatedAt: "2026-11-21T10:00:01.000Z" })),
  ]
  const tasks = readCodevalancheRunTasks(events)
  assert.deepEqual(tasks?.map(task => [task.id, task.state]), [["a", "done"], ["b", "in_progress"]], "an activity-only update keeps the list")
  assert.doesNotMatch(tasks![1]!.title, /abc123/u, "a secret in a title is redacted")
  assert.equal(readCodevalancheRunTasks([stdout(1, "hello")]), null)
})

test("f64: the conversation keeps its list across turns and restarts; the live list wins; a finished list leaves", () => {
  const remembered = [{ id: "a", title: "Old", state: "done" as const }, { id: "b", title: "Left over", state: "pending" as const }]
  const history = [
    { runId: "r0", conversationId: "c1", lastTs: "2026-11-21T09:00:00.000Z", lastSeq: 5, tasks: [{ id: "x", title: "Older", state: "pending" as const }] },
    { runId: "r1", conversationId: "c1", lastTs: "2026-11-21T10:00:00.000Z", lastSeq: 9, tasks: remembered },
    { runId: "r2", conversationId: "c1", lastTs: "2026-11-21T11:00:00.000Z", lastSeq: 3 },
    { runId: "r3", conversationId: "other", lastTs: "2026-11-21T12:00:00.000Z", lastSeq: 3, tasks: [{ id: "z", title: "Not ours", state: "pending" as const }] },
  ]
  const afterRestart = selectCodevalancheConversationTaskList({ conversationId: "c1", liveRunId: null, livePlan: null, runHistory: history })
  assert.deepEqual(afterRestart?.tasks.map(task => task.title), ["Old", "Left over"], "the newest run of THIS conversation that wrote a list")
  assert.equal(afterRestart?.doneCount, 1)
  // Plan in chat 3 (7 Dec 2026): the plan stands in the chat; the card never shows it again.
  assert.equal(shouldShowCodevalancheConversationTasks(afterRestart, false), false)
  assert.equal(shouldShowCodevalancheConversationTasks(afterRestart, true), false)

  const live = selectCodevalancheConversationTaskList({ conversationId: "c1", liveRunId: "r4", livePlan: { steps: [{ id: "n", title: "New", state: "in_progress" }] }, runHistory: history })
  assert.deepEqual(live?.tasks.map(task => task.title), ["New"])
  assert.equal(shouldShowCodevalancheConversationTasks(live, true), false, "while the turn runs, its list stands in the transcript, not twice")
  assert.equal(shouldShowCodevalancheConversationTasks(live, false), false, "a stopped turn's unfinished list stays open under its line in the chat")

  const finished = selectCodevalancheConversationTaskList({ conversationId: "c1", liveRunId: "r4", livePlan: { steps: [{ id: "n", title: "New", state: "done" }] }, runHistory: history })
  assert.equal(shouldShowCodevalancheConversationTasks(finished, false), false)
  assert.equal(selectCodevalancheConversationTaskList({ conversationId: "c2", liveRunId: null, livePlan: null, runHistory: history }), null)
  assert.deepEqual(buildCodevalancheStudioComposerBannerStack({ hasActiveGoal: true, hasPendingApproval: false, queuedPromptCount: 0, hasConversationTasks: true }).map(item => item.kind), ["goal", "tasks"])
})

test("f64: the history row's tasks survive the wire only whole", async () => {
  const base = { runId: "r1", status: "idle", lastTs: "t", lastSeq: 1 }
  const read = async (tasks: unknown) => (await parseCodevalancheAgentRunHistoryResponse({ ok: true, json: async () => ({ ok: true, runs: [{ ...base, tasks }] }) })).runs[0]!.tasks
  // A field a newer engine adds does not cost the list; nothing on screen reads it.
  assert.deepEqual((await read([{ id: "a", title: "A", state: "pending", extra: 1 }]))?.map(({ id, title, state }) => ({ id, title, state })), [{ id: "a", title: "A", state: "pending" }])
  assert.equal(await read([{ id: "a", title: "A", state: "weird" }]), undefined)
  assert.equal(await read(undefined), undefined)
})
