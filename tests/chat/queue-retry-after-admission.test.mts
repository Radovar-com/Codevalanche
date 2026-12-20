import { composerFixture } from "../_helpers/a02ComposerControllerHarness.mts"
import { createAgentChatSubmitFixture } from "../_helpers/agentChatSubmitFixture.mts"
import { useAgentChatQueueAuthority } from "../../app/studio/_components/containers/agentChatQueueAuthorityHook.ts"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"

// Exercise Enter through the actual decision, handover, composer and durable client.
// Model only the network and native boundary: the worker consumes the row and
// remembers its key, but both the first reply and the immediate receipt read fail.
function scenario(t: TestContext, receiptAvailable = false) {
  const box = composerFixture()
  const scope = { workspaceId: "workspace", conversationId: "A" }
  const key = "workspace:A"
  const active = { current: key }
  const other = { ...box.chat, agentPrompt: "draft B" }
  const requests: string[] = []
  const effects: string[] = []
  const stops: string[] = []
  const admitted = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<boolean>()
  let saved: unknown
  let live: string | null = "first"
  const capability = { steerSupported: true, effectiveBehavior: "queue" as "queue" | "steer", unsupportedReason: null }
  const fetchImpl = async (target: string | URL, init?: RequestInit) => {
    const url = new URL(target, "https://queue.invalid")
    assert.equal(url.pathname, "/api/codevalanche/workspaces/workspace/prompt-queue")
    const snapshot = { ...scope, queueGeneration: "pqg_0", sequence: requests.length ? 4 : 0, rows: [], claims: [], steering: [] }
    if (init?.method !== "POST") {
      assert.equal(url.searchParams.get("conversationId"), "A")
      if (url.searchParams.has("enqueueReceiptKey")) {
        assert.equal(url.searchParams.get("enqueueReceiptKey"), requests[0])
        if (!receiptAvailable) throw new TypeError("receipt unavailable")
        return Response.json({ ok: true, snapshot, enqueueReceipt: { sequence: 1 } })
      }
    } else {
      const body = JSON.parse(String(init.body))
      assert.equal(body.kind, "enqueue")
      assert.equal(body.conversationId, "A")
      if (!requests.includes(body.idempotencyKey)) effects.push("queue:" + body.payload.body)
      requests.push(body.idempotencyKey)
      if (requests.length === 1) {
        saved = body.payload
        admitted.resolve()
        if (!await answer.promise) throw new TypeError("answer lost")
      } else assert.deepEqual(body.payload, saved)
    }
    return Response.json({ ok: true, snapshot })
  }
  t.mock.method(globalThis, "fetch", fetchImpl)
  let authority!: ReturnType<typeof useAgentChatQueueAuthority>
  function Queue() {
    authority = useAgentChatQueueAuthority({ ...scope, applySnapshot: () => {} })
    return null
  }
  renderToStaticMarkup(createElement(Queue))
  box.input.queueAuthority = authority
  t.mock.method(authority, "retryByPromptId", async () => { effects.push("resume"); return true })
  const fixture = createAgentChatSubmitFixture({
    context: { ...scope, conversationKey: key, selectedPath: null, projectContext: null },
    model: { ...box.input.selectedChatModel, provider: "openai", providerStatus: "ready", tier: "advanced", reasoningEfforts: ["medium"] },
    ports: { activeConversationKeyRef: active },
    followUp: {
      queueAuthority: authority,
      getConversationChatState: id => id === key ? box.chat : other,
      dispatchChatActionForConversation: (id, action) => { assert.equal(id, key); box.input.dispatch(action) },
      handleQueueAgentPrompt: (...args) => box.render().handleQueueAgentPrompt(...args),
    },
    entry: {
      chat: box.chat, followUpCapability: capability,
      readLiveRun: () => ({ isRunning: Boolean(live), runId: live }),
      agentChatRunActivity: { isRunning: true },
      stopAgentRun: target => { stops.push(target?.runId ?? "missing") },
      steerRunningAgent: async attempt => { effects.push("steer:" + attempt.message); return "delivered" },
      submitDraftAfterPermission: async ({ draft }) => { effects.push("direct:" + draft.body); return true },
    },
  })
  return { box, active, key, other, requests, effects, stops, admitted, answer,
    retry: fixture.entryPorts.failedSendRetryMarkersRef.current,
    next(run: string | null) {
      live = run
      box.chat.isRunningAgent = Boolean(run)
      capability.effectiveBehavior = "steer"
    },
    press: (redirect = false) => fixture.entryActions.handleRunAgentLoop({ preventDefault() {} } as never, null, redirect ? { redirect: true } : undefined),
  }
}

for (const next of [null, "successor"]) {
  test("a consumed enqueue with a lost receipt keeps its key after switching away and back, next run " + next, async t => {
    const s = scenario(t)
    const first = s.press()
    await s.admitted.promise
    s.active.current = "workspace:B"
    s.answer.resolve(false)
    assert.equal(await first, "refused")
    assert.equal(s.other.agentPrompt, "draft B")
    assert.equal(s.box.chat.agentPrompt, "ORIGINAL")
    s.active.current = s.key
    s.next(next)
    assert.equal(await s.press(), "accepted")
    assert.deepEqual(s.effects, ["queue:ORIGINAL"])
    assert.deepEqual(s.requests, [s.requests[0], s.requests[0]])
    assert.equal(s.box.chat.agentPrompt, "")
    s.next(null)
    s.box.chat.agentPrompt = "ORIGINAL"
    assert.equal(await s.press(), "accepted")
    assert.deepEqual(s.effects, ["queue:ORIGINAL", "direct:ORIGINAL"])
  })
}

test("Stop with an unresolved enqueue stops the successor without sending the old words to it", async t => {
  const s = scenario(t)
  s.answer.resolve(false)
  assert.equal(await s.press(), "refused")
  s.next("successor")
  assert.equal(await s.press(true), "refused")
  assert.deepEqual(s.stops, ["successor"])
  assert.deepEqual(s.effects, ["queue:ORIGINAL"])
  assert.equal(s.box.chat.agentPrompt, "ORIGINAL")
  s.next(null)
  assert.equal(await s.press(), "accepted")
  assert.deepEqual(s.effects, ["queue:ORIGINAL"])
})

test("confirming a lost enqueue spends its retry marker without promoting the row or resuming the queue", async t => {
  const s = scenario(t)
  s.retry.attach(s.key, "failed-start")
  s.answer.resolve(false)
  assert.equal(await s.press(), "refused")
  assert.equal(s.retry.peek(s.key), "failed-start")
  s.next(null)
  assert.equal(await s.press(), "accepted")
  assert.equal(s.retry.peek(s.key), null)
  assert.deepEqual(s.effects, ["queue:ORIGINAL"])
})

test("a late success after switching does not consume newer typing or attach a retry to it", async t => {
  const s = scenario(t)
  const first = s.press()
  await s.admitted.promise
  s.box.chat.agentPrompt = "new words"
  s.box.render()
  s.active.current = "workspace:B"
  s.answer.resolve(true)
  assert.equal(await first, "accepted")
  assert.equal(s.other.agentPrompt, "draft B")
  assert.equal(s.box.chat.agentPrompt, "new words")
  s.active.current = s.key
  s.next(null)
  assert.equal(await s.press(), "accepted")
  assert.deepEqual(s.effects, ["queue:ORIGINAL", "direct:new words"])
})


test("an immediate receipt after a lost reply releases the key for a deliberate new send", async t => {
  const s = scenario(t, true)
  s.answer.resolve(false)
  assert.equal(await s.press(), "accepted")
  assert.equal(s.box.chat.agentPrompt, "")
  s.next(null)
  s.box.chat.agentPrompt = "ORIGINAL"
  assert.equal(await s.press(), "accepted")
  assert.equal(s.requests.length, 1)
  assert.deepEqual(s.effects, ["queue:ORIGINAL", "direct:ORIGINAL"])
})
