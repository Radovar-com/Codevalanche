import assert from "node:assert/strict"
import test from "node:test"
import { stopAgentChatDesktopRun } from "../../app/studio/_components/containers/agentChatStopRunActions.ts"
import {
  answerCodevalancheAgentElicitation,
  answerCodevalancheAgentUserQuestion,
  approveCodevalancheAgentRun,
  rejectCodevalancheAgentRunApproval,
  requestCodevalancheAgentRunCancel,
  type CodevalancheAgentProtocolFetch,
} from "../../lib/agent/codevalancheAgentProtocolClient.ts"
import { agentMessageRoutes } from "../../lib/generated/contracts/agent-message/index.ts"

const runId = "run_fixture"
const commandId = "fixture_command"
const approval = { runId, commandId, approvalId: "approval_network_1", scope: "network" }
const answers = { question_1: { selectedOptionIds: ["option_2"] } }
const question = { runId, commandId, requestId: "question_fixture", answers }
const occurrence = { expectedRequestEventRef: "native-request:run_fixture:3", expectedRequestRevision: 3 }
const stop = {
  runId, requestId: commandId, reason: "user", autoCancelIfSafe: true,
  pressedAtMs: Date.UTC(2026, 0, 1), viewEpoch: "fixture_epoch", viewSeq: 4,
}
const stopBody = {
  id: commandId, reason: "user", autoCancelIfSafe: true,
  pressedAt: "2026-01-01T00:00:00.000Z", viewEpoch: "fixture_epoch", viewSeq: 4,
}

type Send = (transport: CodevalancheAgentProtocolFetch) => Promise<unknown>
type Operation = "runs.approve" | "runs.question" | "runs.cancel"

// Compare the serialized body with a historical sample. A question's envelope ID
// is fresh and distinct from the pending request ID carried in that body.
async function exchange(operation: Operation, send: Send, body: object, status: number, reply: object) {
  const calls: unknown[] = []
  let expectedReply = reply
  const result = await send(async (path, init) => {
    const data = JSON.parse(init?.body ?? "null")
    if (operation === "runs.question") {
      assert.match(data.id, /^req_question_.+$/u)
      assert.notEqual(data.id, data.requestId)
      if ("requestId" in reply) expectedReply = { ...reply, requestId: data.id }
    }
    calls.push({
      path, method: init?.method, command: init?.headers?.["x-codevalanche-command-id"],
      data: operation === "runs.question" ? { ...data, id: "<generated>" } : data,
    })
    return Response.json(expectedReply, { status })
  })
  assert.deepEqual(calls, [{
    path: agentMessageRoutes[operation].path(runId), method: "POST", command: commandId,
    data: operation === "runs.question" ? { ...body, id: "<generated>" } : body,
  }])
  assert.deepEqual(result, expectedReply)
}

test("1.1.90 single network approval can resume another run without a request ID", async () => {
  await exchange("runs.approve", transport => approveCodevalancheAgentRun(approval, transport),
    { approvalId: approval.approvalId, scope: "network", grant: "auto" }, 200,
    { ok: true, runId, delivered: false, resumed: true, nextRunId: "run_next" })
})

test("1.1.90 explicit batch and denial preserve their occurrence and distinct refusal codes", async () => {
  await exchange("runs.approve", transport => approveCodevalancheAgentRun({ ...approval, ...occurrence, batched: true }, transport),
    { approvalId: approval.approvalId, scope: "network", grant: "batch", batched: true, ...occurrence }, 409,
    { requestId: "reply", ok: false, runId, error: "codevalanche_agent_approval_not_pending" })
  await exchange("runs.approve", transport => rejectCodevalancheAgentRunApproval({ ...approval, ...occurrence, reason: "Declined" }, transport),
    { approvalId: approval.approvalId, scope: "network", grant: "deny", batched: false, reason: "Declined", ...occurrence }, 400,
    { requestId: "reply", ok: false, runId, error: "codevalanche_agent_approval_scope_mismatch" })
})

test("1.1.90 expired native approval carries a code and message without request or run IDs", async () => {
  await exchange("runs.approve", transport => approveCodevalancheAgentRun(approval, transport),
    { approvalId: approval.approvalId, scope: "network", grant: "auto" }, 409,
    { ok: false, code: "native_approval_expired", error: "This request is no longer waiting for an answer: the agent that asked has stopped (for example, after a restart). Nothing was allowed or denied." })
})

test("1.1.90 selected option answer can be carried to a new run", async () => {
  await exchange("runs.question", transport => answerCodevalancheAgentUserQuestion(question, transport),
    { requestId: question.requestId, answers }, 200,
    { ok: true, runId, delivered: false, resumed: true, nextRunId: "run_next" })
})

test("1.1.90 form refusals preserve a field error and a closed form with null details", async () => {
  for (const [status, error, details] of [
    [400, "elicitation_content_invalid", { field: "choice", rule: "required" }],
    [409, "elicitation_closed", null],
  ] as const) {
    const elicitation = { action: "accept", content: {} } as const
    await exchange("runs.question", transport => answerCodevalancheAgentElicitation({
      runId, commandId, requestId: "form_fixture", elicitation, ...occurrence,
    }, transport), { requestId: "form_fixture", elicitation, ...occurrence }, status,
    { requestId: "reply", ok: false, runId, error, details })
  }
})

test("1.1.90 Stop refusal on HTTP 200 preserves the independent queue receipt", async () => {
  await exchange("runs.cancel", transport => requestCodevalancheAgentRunCancel(stop, transport), stopBody, 200,
    { requestId: commandId, ok: false, runId, error: "stop_target_started_after_press",
      queuePause: { attempted: false, paused: false, error: null } })
})

for (const [action, send] of [
  ["runs.approve", (transport: CodevalancheAgentProtocolFetch) => approveCodevalancheAgentRun(approval, transport)],
  ["runs.question", (transport: CodevalancheAgentProtocolFetch) => answerCodevalancheAgentUserQuestion(question, transport)],
] as const) {
  test(`${action} timeout carries no receipt and does not repeat the decision`, async () => {
    const timeout = new DOMException("Expired", "TimeoutError")
    const calls: string[] = []
    await assert.rejects(send(async (path, init) => {
      calls.push(`${init?.method} ${path}`)
      throw timeout
    }), error => error === timeout)
    assert.deepEqual(calls, [`POST ${agentMessageRoutes[action].path(runId)}`])
  })
}

const unconfirmed = {
  stopped: false, timedOut: true, error: { key: "studio.core.agentBackgroundWorkStoppedUnconfirmed" },
}
// Historical GET state (1.1.90 kernel::empty_state after run.started and
// run.cancel.requested). Keep it independent of the current client's schema.
const requestedState = {
  runId, parentRunId: null, correlationId: null, status: "cancel_requested",
  startedAt: "2025-12-31T23:59:59.000Z", actor: { id: "fixture-user", kind: "local_user" },
  workspace: { id: "fixture-workspace", rootRef: "local:fixture" }, goal: null, engine: null,
  permissionMode: "ask", permissionSnapshot: [], fullAccessAuthority: null, retryOfRunId: null,
  effectivePermissions: [], toolCalls: [], planProposals: [], evidence: [], claimWaivers: [],
  budget: { entries: [], exhausted: false, blockingReasons: [] }, externalDiffDecisions: [],
  pendingUserQuestion: null, pendingApprovalIds: [], cancelRequested: true, finishedAt: null,
  failedReason: null, recovery: null, degradedEvents: [],
}
const receipt = {
  ok: true, runId, requestId: "read",
  state: { ...requestedState, status: "cancelled", cancelRequested: false, finishedAt: "2026-01-01T00:00:01.000Z" },
}
for (const [name, status, read, expected] of [
  ["unavailable", 200, { ok: false, runId, requestId: "read" }, unconfirmed],
  ["failed HTTP response", 503, receipt, unconfirmed],
  ["different run", 200, { ...receipt, state: { ...receipt.state, runId: "run_elsewhere" } }, unconfirmed],
  ["unknown status", 200, { ...receipt, state: { ...receipt.state, status: "future_status" } }, unconfirmed],
  ["requested", 200, { ...receipt, state: requestedState }, { stopped: false, pending: true }],
  ["confirmed", 200, receipt, { stopped: true }],
] as const) {
  test(`1.1.90 Stop press survives two timeouts and one read: ${name}`, async () => {
    const calls: [string | undefined, string][] = []
    const attempts: NonNullable<Parameters<CodevalancheAgentProtocolFetch>[1]>[] = []
    const fetchImpl: CodevalancheAgentProtocolFetch = async (path, init) => {
      calls.push([init?.method, path])
      if (init?.method === "POST") {
        attempts.push(init)
        throw new DOMException("Expired", "TimeoutError")
      }
      return Response.json(read, { status })
    }
    const result = await stopAgentChatDesktopRun({
      runId, response: requestCodevalancheAgentRunCancel(stop, fetchImpl), fetchImpl,
    })
    const cancelPath = agentMessageRoutes["runs.cancel"].path(runId)
    assert.deepEqual(calls, [["POST", cancelPath], ["POST", cancelPath], ["GET", agentMessageRoutes["runs.events"].path(runId)]])
    const [first, retry] = attempts
    assert.ok(first.signal && retry.signal)
    assert.notEqual(first.signal, retry.signal)
    assert.deepEqual(JSON.parse(first.body ?? "null"), stopBody)
    assert.equal(first.body, retry.body)
    for (const attempt of attempts) assert.equal(attempt.headers?.["x-codevalanche-command-id"], commandId)
    assert.deepEqual(result, expected)
  })
}

const invalid = { requestId: "unknown", ok: false, error: "invalid_agent_protocol_response" }
for (const [name, submit] of [
  ["allow", (send: CodevalancheAgentProtocolFetch) => approveCodevalancheAgentRun(approval, send)],
  ["deny", (send: CodevalancheAgentProtocolFetch) => rejectCodevalancheAgentRunApproval(approval, send)],
  ["answer", (send: CodevalancheAgentProtocolFetch) => answerCodevalancheAgentUserQuestion(question, send)],
] as const) {
  test(name + " distinguishes an omitted envelope ID from null and a new turn from its origin", async () => {
    const carried = { ok: true, runId, delivered: false, resumed: true, nextRunId: "run_next" }
    const read = (body: object) => submit(async () => Response.json(body))
    assert.deepEqual(await read(carried), carried)
    const identified = { ...carried, requestId: "reply" }
    assert.deepEqual(await read(identified), identified)
    assert.deepEqual(await read({ ...carried, requestId: null }), invalid)
    assert.deepEqual(await read({ ok: true, delivered: false, resumed: true, nextRunId: runId }), invalid)
    assert.deepEqual(await read({ ...carried, nextRunId: runId }), invalid)
  })
}

for (const [stage, timeout] of [
  ["headers", { code: "native_request_timeout" }],
  ["body", { code: "native_request_timeout" }],
  ["foreign body", { name: "TimeoutError" }],
] as const) {
  test("Stop preserves the original press through a timeout at " + stage + " and an unknown read", async () => {
    const calls: string[] = []
    const bodies: (string | undefined)[] = []
    const disposed: string[] = []
    const fetchImpl: CodevalancheAgentProtocolFetch = async (url, init) => {
      calls.push(init?.method + " " + url)
      if (init?.method === "POST") {
        bodies.push(init.body)
        if (stage === "headers") throw timeout
        return { ok: true, json: async () => { throw timeout } }
      }
      return Response.json({ ok: true, runId, state: { runId, status: "unrecognized" } })
    }
    const result = await stopAgentChatDesktopRun({
      runId, response: requestCodevalancheAgentRunCancel(stop, fetchImpl), fetchImpl,
      disposeQueue: async id => { disposed.push(id) },
    })
    const post = "POST " + agentMessageRoutes["runs.cancel"].path(runId)
    assert.deepEqual(calls, [post, post, "GET " + agentMessageRoutes["runs.events"].path(runId)])
    assert.deepEqual(JSON.parse(bodies[0] ?? "null"), stopBody)
    assert.equal(bodies[1], bodies[0])
    assert.deepEqual(disposed, [])
    assert.deepEqual(result, unconfirmed)
  })
}

test("a legacy Stop with a null run and an unknown state never confirms cancellation", async () => {
  const body = { ok: true, runId: null, error: null, state: { status: "unrecognized" } }
  const read = (value: object) => requestCodevalancheAgentRunCancel(stop, async () => Response.json(value))
  assert.deepEqual(await read({ ...body, requestId: null }), invalid)
  const response = read(body)
  assert.deepEqual(await response, body)
  const result = await stopAgentChatDesktopRun({ runId, response })
  assert.equal(result.stopped, false)
  assert.equal(result.ended, undefined)
  assert.equal(result.pending, undefined)
  assert.ok(result.error)
})

test("a timeout while reading Stop can retry into a legacy receipt without an envelope ID", async () => {
  const sent: (string | undefined)[] = []
  const legacy = { ok: true, runId, error: null, state: { status: "cancelled" } }
  const fetchImpl: CodevalancheAgentProtocolFetch = async (url, init) => {
    assert.equal(url, agentMessageRoutes["runs.cancel"].path(runId))
    assert.equal(init?.method, "POST")
    sent.push(init?.body)
    if (sent.length === 1) return { ok: true, json: async () => { throw Object.assign(new Error("Expired"), { code: "native_request_timeout" }) } }
    return Response.json(legacy)
  }
  const response = requestCodevalancheAgentRunCancel(stop, fetchImpl)
  assert.deepEqual(await response, legacy)
  assert.deepEqual(await stopAgentChatDesktopRun({ runId, response, fetchImpl }), { stopped: true })
  assert.equal(sent.length, 2)
  assert.equal(sent[0], sent[1])
})

test("a received Stop refusal mentioning a timeout is never a thrown timeout", async () => {
  const refusal = { ok: false, error: "native_request_timeout", runId }
  const calls: string[] = []
  const fetchImpl: CodevalancheAgentProtocolFetch = async (url, init) => {
    calls.push(init?.method + " " + url)
    return Response.json(refusal)
  }
  const response = requestCodevalancheAgentRunCancel(stop, fetchImpl)
  assert.deepEqual(await response, refusal)
  const result = await stopAgentChatDesktopRun({ runId, response, fetchImpl })
  assert.equal(result.stopped, false)
  assert.equal(result.timedOut, undefined)
  assert.deepEqual(calls, ["POST " + agentMessageRoutes["runs.cancel"].path(runId)])
})
