import assert from "node:assert/strict"
import test from "node:test"
import {
  answerCodevalancheAgentElicitation,
  answerCodevalancheAgentUserQuestion,
  approveCodevalancheAgentRun,
  rejectCodevalancheAgentRunApproval,
  requestCodevalancheAgentRunCancel,
  type CodevalancheAgentProtocolFetch,
} from "../../lib/agent/codevalancheAgentProtocolClient.ts"

const runId = "run_fixture"
const requestId = "request_fixture"
const approval = { runId, approvalId: "approval_fixture", scope: "terminal.exec" } as const
const question = { runId, requestId, answers: { choice: { freeText: "fixture" } } }
const actions = {
  approve: (send: CodevalancheAgentProtocolFetch) => approveCodevalancheAgentRun(approval, send),
  deny: (send: CodevalancheAgentProtocolFetch) => rejectCodevalancheAgentRunApproval(approval, send),
  answer: (send: CodevalancheAgentProtocolFetch) => answerCodevalancheAgentUserQuestion(question, send),
  elicitation: (send: CodevalancheAgentProtocolFetch) =>
    answerCodevalancheAgentElicitation({ runId, requestId, elicitation: { action: "decline" } }, send),
  stop: (send: CodevalancheAgentProtocolFetch) => requestCodevalancheAgentRunCancel({ runId, requestId }, send),
}
const invalid = { requestId: "unknown", ok: false, error: "invalid_agent_protocol_response" }
const respond = (payload: unknown, status = 200): CodevalancheAgentProtocolFetch =>
  async () => Response.json(payload, { status })

for (const [name, submit] of Object.entries(actions)) {
  test(name + " verifies both branches before exposing a receipt", async () => {
    const success = { ok: true, requestId, runId }
    const failure = { ok: false, requestId, runId, error: "run_terminal:run_fixture:run.finished" }
    for (const body of [null, [], 1, {}, { ...success, ok: "true" }, { ...success, requestId: 0 },
      { ...success, runId: false }, { ...success, state: [] }, { ...success, state: { status: 1 } },
      { ...failure, error: ["invalid"] }, { ...failure, ok: 0 }]) {
      assert.deepEqual(await submit(respond(body)), invalid)
    }
    const valid = { ...success, state: { runId, status: name === "stop" ? "cancelled" : "running" } }
    assert.deepEqual(await submit(respond(valid)), valid)
    assert.deepEqual(await submit(respond(valid, 503)), invalid)
    assert.deepEqual(await submit(respond({ ...valid, runId: "run_other" })), invalid)
    assert.deepEqual(await submit(respond({ ...valid, state: { ...valid.state, runId: "run_other" } })), invalid)
    assert.deepEqual(await submit(async () => new Response("{")), invalid)
  })

  test(name + " does not replace a transport failure with an application receipt", async () => {
    const offline = new TypeError("disconnected")
    let calls = 0
    await assert.rejects(submit(async () => { calls++; throw offline }), error => error === offline)
    assert.equal(calls, 1)
  })
}

for (const submit of [actions.approve, actions.deny, actions.answer]) {
  test(submit.name + " preserves a resumed run without inventing a request id", async () => {
    const resumed = { ok: true, runId, delivered: false, resumed: true, nextRunId: "run_next" }
    assert.deepEqual(await submit(respond(resumed)), resumed)
    const { nextRunId, ...missing } = resumed
    assert.ok(nextRunId)
    assert.deepEqual(await submit(respond(missing)), invalid)
    for (const change of [{ resumed: "yes" }, { delivered: 0 }, { nextRunId: {} }]) {
      assert.deepEqual(await submit(respond({ ...resumed, ...change })), invalid)
    }
  })
}

test("refusals keep their status-specific information", async () => {
  const refusal = { ok: false, code: "native_approval_expired", error: "Approval expired" }
  assert.deepEqual(await actions.approve(respond(refusal, 409)), refusal)
  assert.deepEqual(await actions.deny(respond({ ...refusal, code: false }, 409)), invalid)
  const closed = { ok: false, requestId, runId, error: "elicitation_closed", details: null }
  assert.deepEqual(await actions.elicitation(respond(closed, 409)), closed)
  const badField = { ...closed, error: "elicitation_content_invalid", details: { field: "choice", rule: "required" } }
  assert.deepEqual(await actions.elicitation(respond(badField, 400)), badField)
  assert.deepEqual(await actions.elicitation(respond({ ...badField, details: 1 }, 400)), invalid)
  const settled = { ok: false, requestId, runId, error: "ask_user_question_already_settled" }
  assert.deepEqual(await actions.answer(respond(settled)), settled)
  // A copied 4xx body on a gateway error must not dismiss a live card or
  // attribute a server failure to an invalid form field.
  const ownerClosed = { ok: false, requestId, runId, error: "codevalanche_agent_approval_not_pending" }
  const lost = { ok: false, code: "native_approval_not_delivered", error: "lost", decided: true, delivered: false }
  const terminal = { ok: false, requestId, runId, error: "run_terminal:" + runId + ":run.finished" }
  for (const status of [302, 500, 503]) {
    assert.deepEqual(await actions.approve(respond(refusal, status)), invalid)
    assert.deepEqual(await actions.approve(respond(ownerClosed, status)), invalid)
    assert.deepEqual(await actions.deny(respond(lost, status)), invalid)
    assert.deepEqual(await actions.deny(respond(terminal, status)), invalid)
    assert.deepEqual(await actions.answer(respond(settled, status)), invalid)
    assert.deepEqual(await actions.answer(respond(terminal, status)), invalid)
    assert.deepEqual(await actions.elicitation(respond(closed, status)), invalid)
    assert.deepEqual(await actions.elicitation(respond(badField, status)), invalid)
  }
  const unrelated = { ok: false, requestId, runId, error: "retry later" }
  assert.deepEqual(await actions.answer(respond(unrelated, 500)), unrelated)
  assert.deepEqual(await actions.approve(respond(ownerClosed, 409)), ownerClosed)
  assert.deepEqual(await actions.deny(respond(lost, 409)), lost)
  const stopped = { ok: false, requestId, runId, error: "stop_target_started_after_press" }
  assert.deepEqual(await actions.stop(respond(stopped)), stopped)
})

test("a Stop refusal proves run and queue effects only over successful HTTP", async t => {
  const terminal = { ok: false, requestId, runId, error: "run_terminal:" + runId + ":run.finished" }
  const refused = { ok: false, requestId, runId, error: "host_stop_failed" }
  const queuePause = { attempted: true, paused: true, error: null }
  for (const receipt of [terminal, { ...terminal, queuePause }, { ...refused, queuePause }]) {
    assert.deepEqual(await actions.stop(respond(receipt, 200)), receipt)
  }
  for (const [effect, receipt] of Object.entries({
    terminal, terminalWithPause: { ...terminal, queuePause }, pause: { ...refused, queuePause },
    state: { ...refused, state: { runId, status: "cancelled" } },
    stopped: { ...refused, stoppedRunId: runId }, successor: { ...refused, successorKept: "run_next" },
    kept: { ...refused, answerKept: true }, target: { ...refused, error: "stop_target_started_after_press" },
  })) {
    for (const status of [400, 409, 503]) {
      await t.test(effect + " cannot be confirmed on HTTP " + status, async () => {
        assert.deepEqual(await actions.stop(respond(receipt, status)), invalid)
      })
    }
  }
  const diagnostic = { ok: false, error: "invalid_body", issues: [{ code: "invalid", path: ["id"], message: "Invalid id" }] }
  assert.deepEqual(await actions.stop(respond(diagnostic, 400)), diagnostic)
})

test("invalid serialized requests never enter the transport", async () => {
  let sent = 0
  const send: CodevalancheAgentProtocolFetch = async () => { sent++; return Response.json({ ok: true, runId }) }
  const invalidJSON = <T extends object>(value: T) => Object.defineProperty(value, "toJSON", { value: () => [] })
  const attempts = [
    () => approveCodevalancheAgentRun({ ...approval, scope: "once" }, send),
    () => rejectCodevalancheAgentRunApproval({ ...approval, scope: "once" }, send),
    () => approveCodevalancheAgentRun({ ...approval, expectedRequestRevision: 1.5 }, send),
    () => rejectCodevalancheAgentRunApproval({ ...approval, expectedRequestRevision: 0.25 }, send),
    () => answerCodevalancheAgentUserQuestion({ ...question, answers: invalidJSON({ ...question.answers }) }, send),
    () => answerCodevalancheAgentElicitation({ runId, requestId, elicitation: invalidJSON({ action: "decline" } as const) }, send),
    () => requestCodevalancheAgentRunCancel({ runId, viewEpoch: "view", viewSeq: 0 }, send),
  ]
  for (const attempt of attempts) {
    await assert.rejects(attempt())
    assert.equal(sent, 0)
  }
})

test("request serialization can neither bypass validation nor change between validation and dispatch", async () => {
  let reads = 0
  const answers = Object.defineProperty({ ...question.answers }, "toJSON", {
    value() {
      reads++
      return reads === 1 ? question.answers : ["invalid"]
    },
  })
  let calls = 0
  const result = await answerCodevalancheAgentUserQuestion({ ...question, answers }, async (_path, init) => {
    calls++
    assert.deepEqual(JSON.parse(init?.body ?? "{}").answers, question.answers)
    return Response.json({ ok: true, requestId, runId, state: { runId, status: "running" } })
  })
  assert.equal(result.ok, true)
  assert.equal(reads, 1)
  assert.equal(calls, 1)
})

test("approval ids use UTF-16 units and reject trimming or control characters", async () => {
  const { isApprovalId, operationContracts } = await import("../../lib/generated/contracts/agent-actions/index.ts")
  const limit = operationContracts["runs.approve"].policy.limits.approvalId
  assert.equal(limit.unit, "utf16")
  const atLimit = "🧭".repeat(Math.floor(limit.value / 2)) + "a".repeat(limit.value % 2)
  let calls = 0
  const send: CodevalancheAgentProtocolFetch = async () => {
    calls++
    return Response.json({ ok: true, requestId, runId, state: { runId, status: "running" } })
  }
  for (const value of [undefined, null, false, 1, {}, ["a"]]) assert.equal(isApprovalId(value), false)
  assert.equal(isApprovalId("approval 1"), true)
  assert.equal(isApprovalId(atLimit), true)
  assert.equal((await approveCodevalancheAgentRun({ ...approval, approvalId: atLimit }, send)).ok, true)
  for (const approvalId of ["", " a", "b ", "\u00a0a", "x\u0000y", "x\u001fy", "x\u007fy", atLimit + "a"]) {
    assert.equal(isApprovalId(approvalId), false)
    await assert.rejects(approveCodevalancheAgentRun({ ...approval, approvalId }, send))
    await assert.rejects(rejectCodevalancheAgentRunApproval({ ...approval, approvalId }, send))
  }
  assert.equal(calls, 1)
})

test("each generated action accepts an injected sender and leaves retries to its caller", async () => {
  const { approveRun, answerQuestion, cancelRun } = await import("../../lib/generated/contracts/agent-actions/index.ts")
  const timeout = new DOMException("fixture", "TimeoutError")
  let sends = 0
  const send = async () => { sends++; throw timeout }
  await assert.rejects(approveRun(runId, { approvalId: "a", scope: approval.scope, grant: "auto" }, send), e => e === timeout)
  await assert.rejects(answerQuestion(runId, { id: "q", requestId, answers: question.answers }, send), e => e === timeout)
  await assert.rejects(cancelRun(runId, { id: requestId, reason: "user", autoCancelIfSafe: true }, send), e => e === timeout)
  assert.equal(sends, 3)
})

test("form text uses the native scalar bound per field on the serialized request", async t => {
  const { operationContracts } = await import("../../lib/generated/contracts/agent-actions/index.ts")
  const limit = operationContracts["runs.question"].policy.limits.elicitationInput
  assert.equal(limit.value, 16_000)
  assert.equal(limit.unit, "unicodeScalars")
  const emoji = "🙂".repeat(limit.value)
  const combining = "e\u0301".repeat(limit.value / 2)
  const full = { first: emoji, second: combining, numeric: 10.5, flag: false }
  const receipt = { ok: true, requestId, runId, state: { runId, status: "running" } }
  const posted: unknown[] = []
  const send: CodevalancheAgentProtocolFetch = async (path, init) => {
    assert.ok(path.endsWith("/" + runId + "/question"))
    assert.equal(init?.method, "POST")
    posted.push(JSON.parse(init?.body ?? "null"))
    return Response.json(receipt)
  }
  const submit = (content: Record<string, string | number | boolean>) =>
    answerCodevalancheAgentElicitation({ runId, requestId, elicitation: { action: "accept", content } }, send)

  let serializations = 0
  const changing = Object.defineProperty({ first: "short" }, "toJSON", {
    value() { serializations++; return serializations === 1 ? full : { first: emoji + "x" } },
  })
  assert.deepEqual(await submit(changing), receipt)
  assert.equal(serializations, 1)
  assert.equal(posted.length, 1)
  assert.ok(posted[0] && typeof posted[0] === "object" && "elicitation" in posted[0])
  assert.deepEqual(posted[0].elicitation, { action: "accept", content: full })

  // The form bound does not apply to ordinary free-text answers.
  const answers = { choice: { freeText: emoji + "x" } }
  assert.deepEqual(await answerCodevalancheAgentUserQuestion({ runId, requestId, answers }, send), receipt)
  assert.equal(posted.length, 2)
  assert.ok(posted[1] && typeof posted[1] === "object" && "answers" in posted[1])
  assert.deepEqual(posted[1].answers, answers)

  for (const [kind, over] of Object.entries({
    emoji: emoji + "x", combining: combining + "\u0301", ascii: "x".repeat(16_001),
  })) {
    await t.test("reject 16001 scalars before dispatch for " + kind, async () => {
      assert.equal(Array.from(over).length, 16_001)
      const before = posted.length
      await assert.rejects(submit({ ...full, second: over }), { name: "TypeError", message: "Invalid question request" })
      assert.equal(posted.length, before)
    })
  }
  await t.test("reject 16001 scalars introduced by toJSON before dispatch", async () => {
    let reads = 0
    const inflated = Object.defineProperty({ first: "short" }, "toJSON", {
      value() { reads++; return { first: emoji + "x" } },
    })
    const before = posted.length
    await assert.rejects(submit(inflated), { name: "TypeError", message: "Invalid question request" })
    assert.equal(reads, 1)
    assert.equal(posted.length, before)
  })
})
