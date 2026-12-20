// One command id per user action (17 Dec 2026): the desktop window's Stop, approval and
// question answers name their command, and Stop's one timeout retry reuses the same id, so
// the engine runs the action once.
import assert from "node:assert/strict"
import test from "node:test"
import {
  answerCodevalancheAgentElicitation,
  answerCodevalancheAgentUserQuestion,
  approveCodevalancheAgentRun,
  prepareCodevalancheAgentRunCancel,
  rejectCodevalancheAgentRunApproval,
  requestCodevalancheAgentRunCancel,
} from "../../lib/agent/codevalancheAgentProtocolClient.ts"

const HEADER = "x-codevalanche-command-id"
const held = { beginUrgent: () => () => {} } as never

function recorder() {
  const seen: Array<Record<string, string>> = []
  const fetchImpl = (async (_path: string, init: RequestInit) => {
    seen.push({ ...(init.headers as Record<string, string>) })
    return Response.json({ ok: true, runId: "run_A" })
  }) as never
  return { seen, fetchImpl }
}

test("Stop names its press as its command and the timeout retry reuses it", async () => {
  const prepared = prepareCodevalancheAgentRunCancel({ runId: "run_A", requestId: "press-A" }, 1_000, held)
  assert.equal((prepared.init.headers as Record<string, string>)[HEADER], "press-A")
  prepared.release()
  let attempts = 0
  const seen: string[] = []
  const fetchImpl = (async (_path: string, init: RequestInit) => {
    seen.push((init.headers as Record<string, string>)[HEADER])
    attempts += 1
    if (attempts === 1) throw Object.assign(new Error("timed out"), { name: "TimeoutError" })
    return Response.json({ ok: true, runId: "run_A", state: { runId: "run_A", status: "cancelled" } })
  }) as never
  const answer = await requestCodevalancheAgentRunCancel({ runId: "run_A" }, fetchImpl, 1_000, held)
  assert.equal(answer.ok, true)
  assert.equal(seen.length, 2)
  assert.ok(seen[0]?.startsWith("req_cancel_"))
  assert.equal(seen[1], seen[0], "the retry is the same command")
})

test("approval and question answers carry a command id, the caller's when it gives one", async () => {
  const { seen, fetchImpl } = recorder()
  await approveCodevalancheAgentRun({ runId: "run_A", approvalId: "ap_1", scope: "terminal.exec", commandId: "cmd_click_1" }, fetchImpl)
  await approveCodevalancheAgentRun({ runId: "run_A", approvalId: "ap_1", scope: "terminal.exec" }, fetchImpl)
  await rejectCodevalancheAgentRunApproval({ runId: "run_A", approvalId: "ap_1", scope: "terminal.exec" }, fetchImpl)
  await answerCodevalancheAgentUserQuestion({ runId: "run_A", requestId: "q_1", answers: {} as never }, fetchImpl)
  await answerCodevalancheAgentElicitation({ runId: "run_A", requestId: "q_1", elicitation: { action: "decline" } as never }, fetchImpl)
  assert.equal(seen[0]?.[HEADER], "cmd_click_1")
  assert.match(seen[1]?.[HEADER] ?? "", /^cmd_approve_/)
  assert.match(seen[2]?.[HEADER] ?? "", /^cmd_deny_/)
  assert.match(seen[3]?.[HEADER] ?? "", /^cmd_answer_/)
  assert.match(seen[4]?.[HEADER] ?? "", /^cmd_answer_/)
  assert.notEqual(seen[1]?.[HEADER], seen[2]?.[HEADER], "two actions are two commands")
})

test("an id the engine would refuse is left out instead of breaking the command", () => {
  const prepared = prepareCodevalancheAgentRunCancel({ runId: "run_A", requestId: "press A/1" }, 1_000, held)
  assert.equal((prepared.init.headers as Record<string, string>)[HEADER], undefined)
  prepared.release()
})
