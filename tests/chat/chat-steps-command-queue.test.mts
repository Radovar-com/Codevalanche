import assert from "node:assert/strict"
import test from "node:test"
import { foldCodevalancheAgentRunSteps } from "../../lib/agent/codevalancheAgentRunSteps.ts"

type Events = Parameters<typeof foldCodevalancheAgentRunSteps>[0]
const line = (seq: number, second: number, frame: unknown) => ({
  v: 1, runId: "r", seq, ts: new Date(Date.UTC(2026, 11, 29, 7, 0, second)).toISOString(), kind: "evidence.added", payloadV: 1,
  payload: { kind: "stream_json", toolCallId: "t", content: JSON.stringify(frame) },
})
const call = (id: string) => ({ type: "assistant", message: { id: "m", content: [{ type: "tool_use", id, name: "Bash", input: { command: `run ${id}` } }] }, parent_tool_use_id: null })
const announced = (id: string) => ({ type: "system", subtype: "task_started", task_id: `task-${id}`, tool_use_id: id, is_backgrounded: false, task_type: "local_bash" })
const result = (id: string) => ({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok", is_error: false }] }, parent_tool_use_id: null })
const fold = (events: unknown[]) => foldCodevalancheAgentRunSteps(events as Events).steps

test("a command that waited for the one before it counts only its own time", () => {
  const events = [line(1, 0, call("slow")), line(2, 1, call("fast")), line(3, 3, announced("slow"))]
  const waiting = fold(events)
  assert.ok(waiting[0]!.startedAt)
  assert.equal(waiting[1]!.startedAt, null)
  const done = fold([...events, line(4, 245, result("slow")), line(5, 246, result("fast"))])
  assert.deepEqual(done.map((step) => step.durationMs), [245_000, 1_000])
})

test("commands running side by side keep their own times", () => {
  const done = fold([
    line(1, 0, call("a")), line(2, 1, call("b")), line(3, 3, announced("a")), line(4, 4, announced("b")),
    line(5, 20, result("a")), line(6, 31, result("b")),
  ])
  assert.deepEqual(done.map((step) => step.durationMs), [20_000, 30_000])
})

test("a command asked for while an announced one still runs waits for it too", () => {
  const events = [line(1, 0, call("slow")), line(2, 3, announced("slow")), line(3, 5, call("fast"))]
  assert.equal(fold(events)[1]!.startedAt, null)
  const done = fold([...events, line(4, 245, result("slow")), line(5, 246, result("fast"))])
  assert.deepEqual(done.map((step) => step.durationMs), [245_000, 1_000])
})
