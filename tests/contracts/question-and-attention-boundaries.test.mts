import assert from "node:assert/strict"
import test from "node:test"
import { createCodevalancheStudioProjectsAttentionStore } from "../../app/studio/_components/codevalancheStudioProjectsAttentionStore.ts"
import { normalizeUserQuestionInterruption } from "../../lib/agent/codevalancheAgentRunOwnerUserQuestion.ts"
import { buildCodevalancheUserQuestionAnswerText } from "../../lib/desktop/codevalancheUserQuestionAnswerText.ts"
import { operationContracts } from "../../lib/generated/contracts/agent-actions/index.ts"

test("question admission and resumed answers enforce the same ASCII request identity", () => {
  const max = operationContracts["runs.question"].policy.limits.questionId
  assert.deepEqual(max, { unit: "bytes", value: 160 })
  const questions = [{ id: "q", prompt: "Pick", multiSelect: false, allowOther: false, options: [{ id: "a", label: "A" }] }]
  const admit = (requestId: string) => normalizeUserQuestionInterruption({
    result: { ok: true, output: null, interruption: { kind: "ask_user_question", request: { requestId, questions } } },
    toolCallId: "t", providerId: "fixture", now: "2026-01-01T00:00:00.000Z",
  })
  const resume = (requestId: string) => buildCodevalancheUserQuestionAnswerText({
    requestId, questions, answers: { q: { selectedOptionIds: ["a"] } },
  }, "fixture")
  const longest = "Q_9-" + "x".repeat(max.value - 4)
  assert.equal(admit(longest).requestId, longest)
  assert.equal(resume(longest), "Pick: A")
  assert.equal(resume(" " + longest + " "), "Pick: A")
  assert.throws(() => admit(" q "), /ask_user_question_request_invalid/u)
  for (const id of ["", longest + "x", "q.a", "q a", "é"]) {
    assert.throws(() => admit(id), /ask_user_question_request_invalid/u)
    assert.throws(() => resume(id), /fixture_identity_invalid/u)
  }
})

test("attention hints require two safe nonnegative revisions and tolerate extra fields", async () => {
  const path = "/api/codevalanche/workspaces/ws/projects/attention"
  const descriptor = { scopeKey: "fixture", workspaceId: "ws", conversationId: "coor",
    readUrl: path + "?conversationId=coor", streamUrl: path + "/stream?conversationId=coor" }
  let reads = 0
  let send: (frame: unknown) => void = () => assert.fail("stream not attached")
  const settle = () => new Promise<void>(resolve => setImmediate(resolve))
  const original = globalThis.fetch
  globalThis.fetch = async url => {
    if (url === descriptor.streamUrl) return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        send = frame => controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify(frame) + "\n\n"))
      },
    }))
    assert.equal(url, descriptor.readUrl)
    reads++
    return Response.json({ ok: true, registryRevision: reads, materializationRevision: reads, blocks: [] })
  }
  let release: (() => void) | undefined
  try {
    const store = createCodevalancheStudioProjectsAttentionStore(descriptor)
    release = store.subscribe(() => {})
    await settle()
    const before = reads
    assert.ok(before > 0)
    for (const invalid of [-1, 0.1, "7", null, undefined, Number.MAX_SAFE_INTEGER + 1]) {
      send({ registryRevision: invalid, materializationRevision: before + 1 })
      send({ registryRevision: before + 1, materializationRevision: invalid })
    }
    await settle()
    assert.equal(reads, before)
    send({ registryRevision: Number.MAX_SAFE_INTEGER, materializationRevision: 0, extra: true })
    await settle()
    assert.equal(reads, before + 1)
    send({ registryRevision: 0, materializationRevision: Number.MAX_SAFE_INTEGER })
    await settle()
    assert.equal(reads, before + 2)
  } finally {
    release?.()
    globalThis.fetch = original
  }
})
