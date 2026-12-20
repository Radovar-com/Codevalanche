import assert from "node:assert/strict"
import test from "node:test"
import { sendCodevalancheAgentApprovalAnswer, sendCodevalancheAgentElicitationAnswer, sendCodevalancheAgentQuestionAnswer } from "../../app/studio/_components/containers/agentChatHumanAnswerSend.ts"

// SPEC-DECISIONS §3 (Maintainer, 14 Nov 2026): the chat's cards and the project's DECISIONS list send an
// answer through ONE module, fenced to the card that was on screen.
const APPROVAL = { approvalId: "a-1", scope: "terminal.exec" as const, commandPreview: "npm test", cwd: null, timeoutMs: null,
  expectedRequestEventRef: "native-request:run-1:4", expectedRequestRevision: 2 }

test("a chat answer that times out leaves its card available and is never resent", async t => {
  const projection = {
    runId: "run-1", pendingApproval: APPROVAL, pendingRemoteApproval: null,
    pendingUserQuestion: { requestId: "q-1", questions: [] },
  } as never
  const received: Array<{ signal?: AbortSignal | null; method?: string }> = []
  t.mock.timers.enable({ apis: ["setTimeout"] })
  t.mock.method(globalThis, "fetch", (_url: string, init?: RequestInit) => {
    received.push({ signal: init?.signal, method: init?.method })
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
    })
  })

  const pending = [
    sendCodevalancheAgentApprovalAnswer({ projection, approvalId: "a-1", scope: "terminal.exec", choice: "once" }),
    sendCodevalancheAgentApprovalAnswer({ projection, approvalId: "a-1", scope: "terminal.exec", choice: "deny" }),
    sendCodevalancheAgentQuestionAnswer({ projection, answers: {} }),
    sendCodevalancheAgentElicitationAnswer({ projection, answer: { action: "cancel" } }),
  ]
  assert.equal(received.length, 4)
  assert.ok(received.every(request => request.method === "POST" && request.signal instanceof AbortSignal))
  t.mock.timers.tick(299_999)
  assert.ok(received.every(request => request.signal?.aborted === false))
  t.mock.timers.tick(1)

  for (const outcome of await Promise.all(pending)) {
    assert.equal(outcome?.ok, false)
    assert.equal(outcome?.ok === false && outcome.notNeeded, false)
    assert.deepEqual(outcome?.ok === false && outcome.message, { key: "studio.failure.appBusy" })
  }
  assert.equal(received.length, 4, "an unconfirmed approval or answer may already have reached the engine")
})

test("allow once, allow always and deny carry the card's fence and the right grant", async () => {
  const calls: Array<[string, Record<string, unknown>]> = []
  const client = {
    approve: (async (body: Record<string, unknown>) => { calls.push(["approve", body]); return { ok: true } }) as never,
    reject: (async (body: Record<string, unknown>) => { calls.push(["reject", body]); return { ok: true } }) as never,
  }
  const projection = { runId: "run-1", pendingApproval: APPROVAL, pendingRemoteApproval: null, pendingUserQuestion: null } as never
  for (const choice of ["once", "always", "deny"] as const) {
    const outcome = await sendCodevalancheAgentApprovalAnswer({ projection, approvalId: "a-1", scope: "terminal.exec", choice, client })
    assert.deepEqual(outcome, { ok: true, runId: "run-1", nextRunId: null })
  }
  assert.deepEqual(calls.map(([kind, body]) => [kind, body.batched ?? false, body.expectedRequestEventRef, body.expectedRequestRevision]), [
    ["approve", false, "native-request:run-1:4", 2], ["approve", true, "native-request:run-1:4", 2], ["reject", false, "native-request:run-1:4", 2],
  ])
  assert.ok(calls.every(([, body]) => typeof body.resumePrompt === "string" && (body.resumePrompt as string).length > 0), "a resume prompt for an answer nobody waits for")
})

test("an answer nothing waits for any more is 'not needed'; a handed-off answer names the new run", async () => {
  const projection = { runId: "run-1", pendingApproval: APPROVAL, pendingRemoteApproval: null, pendingUserQuestion: null } as never
  const gone = await sendCodevalancheAgentApprovalAnswer({ projection, approvalId: "a-1", scope: "terminal.exec", choice: "once",
    client: { approve: (async () => ({ ok: false, error: "approval_not_pending" })) as never } })
  assert.equal(gone?.ok, false)
  assert.equal(gone?.ok === false && gone.notNeeded, true)
  const failed = await sendCodevalancheAgentApprovalAnswer({ projection, approvalId: "a-1", scope: "terminal.exec", choice: "deny",
    client: { reject: (async () => ({ ok: false, error: "The agent stopped." })) as never } })
  assert.equal(failed?.ok === false && failed.notNeeded, false)
  assert.match(failed?.ok === false ? String(failed.message) : "", /The agent stopped\./u, "the server's real reason is kept")
  const handed = await sendCodevalancheAgentApprovalAnswer({ projection, approvalId: "a-1", scope: "terminal.exec", choice: "once",
    client: { approve: (async () => ({ ok: true, resumed: true, nextRunId: "run-2" })) as never } })
  assert.deepEqual(handed, { ok: true, runId: "run-1", nextRunId: "run-2" })
})

test("a question's answers go to its run and request, with its fence; nothing without a pending question", async () => {
  const sent: Record<string, unknown>[] = []
  const question = { requestId: "q-1", expectedRequestEventRef: "native-request:run-1:9", questions: [] }
  const projection = { runId: "run-1", pendingApproval: null, pendingRemoteApproval: null, pendingUserQuestion: question } as never
  const outcome = await sendCodevalancheAgentQuestionAnswer({ projection, answers: { q1: { freeText: "blue" } } as never,
    client: { answer: (async (body: Record<string, unknown>) => { sent.push(body); return { ok: true } }) as never } })
  assert.deepEqual(outcome, { ok: true, runId: "run-1", nextRunId: null, requestId: "q-1" })
  assert.deepEqual(sent[0], { runId: "run-1", requestId: "q-1", answers: { q1: { freeText: "blue" } }, expectedRequestEventRef: "native-request:run-1:9",
    resumePrompt: "These are my answers to your question. Continue where you left off. My earlier instructions still apply." })
  assert.equal(await sendCodevalancheAgentQuestionAnswer({ projection: { runId: "run-1", pendingUserQuestion: null } as never, answers: {} as never }), null)
})

// f67 (pas 2, lot 3, 20 Nov 2026): an answer to the agent's question that nothing
// waits for any more (the app restarted) is carried by a new turn, as a late Allow is.
test("f67: a question's answer the server carried into a new turn names that turn", async () => {
  const question = { requestId: "q-1", questions: [] }
  const projection = { runId: "run-1", pendingApproval: null, pendingRemoteApproval: null, pendingUserQuestion: question } as never
  const handed = await sendCodevalancheAgentQuestionAnswer({ projection, answers: { q1: { freeText: "blue" } } as never,
    client: { answer: (async () => ({ ok: true, runId: "run-1", delivered: false, resumed: true, nextRunId: "run-2" })) as never } })
  assert.deepEqual(handed, { ok: true, runId: "run-1", nextRunId: "run-2", requestId: "q-1" })
})
