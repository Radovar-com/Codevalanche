import assert from "node:assert/strict"
import test from "node:test"
import { readAgentChatLostFollowUps, sendAgentChatLostFollowUpAgain } from "../../app/studio/_components/containers/agentChatLostFollowUps.ts"
import { composerFixture, queuedRow, readyFile } from "../_helpers/a02ComposerControllerHarness.mts"
import { createAgentChatSubmitFixture } from "../_helpers/agentChatSubmitFixture.mts"

const words = "replay:hi"
const old = queuedRow({ body: words })
const initial = { queueGeneration: "pqg_0", sequence: 1 }
const completed = { ...initial, sequence: 4 }

function queue(rows = [old]) {
  const c = composerFixture()
  c.chat.agentPrompt = words
  c.chat.isRunningAgent = false
  c.rows.current = rows
  let expectation: typeof initial | null = initial
  let reads = 0
  c.input.queueAuthority.captureExpectation = () => expectation
  c.input.queueAuthority.refresh = async () => {
    reads++
    c.rows.current = []
    expectation = completed
  }
  return { ...c, reads: () => reads, set: (value: typeof initial | null) => { expectation = value } }
}

test("a second Enter after native complete_claim, before the next queue poll, admits the same words once", async () => {
  const c = queue()
  const controller = c.render()
  const fixture = createAgentChatSubmitFixture({
    model: { ...c.input.selectedChatModel, provider: "openai", providerStatus: "ready", tier: "advanced", reasoningEfforts: ["medium"] },
    entry: { chat: { ...createAgentChatSubmitFixture().entryPorts.chat, ...c.chat } },
    followUp: {
      getConversationChatState: () => c.chat,
      dispatchChatActionForConversation: (_key, action) => c.input.dispatch(action),
      handleQueueAgentPrompt: controller.handleQueueAgentPrompt,
    },
  })
  assert.equal(await fixture.entryActions.handleRunAgentLoop({ preventDefault() {} } as never, null), "accepted")
  assert.equal(c.reads(), 1)
  assert.deepEqual(c.queued.map(draft => draft.body), [words])
  assert.notEqual(c.queued[0].id, old.id)
  assert.equal(c.chat.agentPrompt, "")
  assert.deepEqual(c.errors.filter(Boolean), [])
})

test("a queue that drained from its limit can take one new draft, preserving newer typing and its own files", async () => {
  const c = queue(Array.from({ length: 20 }, (_, i) => queuedRow({ id: String(i), body: String(i) })))
  c.chat.pendingChatAttachments = [readyFile("original")]
  c.chat.composerReferences = ["@old"]
  const refresh = c.input.queueAuthority.refresh
  c.input.queueAuthority.refresh = async () => {
    await refresh()
    c.chat.agentPrompt = "my new draft"
    c.chat.composerReferences = ["@new"]
    c.chat.pendingChatAttachments = [...c.chat.pendingChatAttachments, readyFile("later")]
    c.render()
  }
  assert.equal(await c.render().handleQueueAgentPrompt(null), true)
  assert.equal(c.reads(), 1)
  assert.deepEqual(c.queued.map(draft => draft.body), [words])
  assert.deepEqual(c.queued[0].references, ["@old"])
  assert.deepEqual(c.queued[0].attachments.map((file: { localId: string }) => file.localId), ["original"])
  assert.equal(c.chat.agentPrompt, "my new draft")
  assert.deepEqual(c.chat.composerReferences, ["@new"])
  assert.deepEqual(c.chat.pendingChatAttachments.map((file: { localId: string }) => file.localId), ["later"])
})

for (const [label, expected, rows] of [
  ["a pending duplicate with a new id", completed, [queuedRow({ id: "other", body: " replay:hi " })]],
  ["a full queue", completed, Array.from({ length: 20 }, (_, i) => queuedRow({ id: String(i), body: String(i) }))],
  ["an abandoned conversation", null, []],
  ["a replacement generation", { ...completed, queueGeneration: "pqg_1" }, []],
  ["no confirmed advance", initial, []],
  ["an unreadable queue", "failed", []],
] as const) {
  test(`a suspected duplicate remains refused with ${label}`, async () => {
    const c = queue()
    c.input.queueAuthority.refresh = async () => {
      if (expected === "failed") throw Error("offline")
      c.set(expected)
      c.rows.current = [...rows]
    }
    assert.equal(await c.render().handleQueueAgentPrompt(null), undefined)
    assert.equal(c.queued.length, 0)
    assert.equal(c.chat.agentPrompt, words)
    assert.equal(c.errors.filter(Boolean).length, expected === null ? 0 : 1)
  })
}

for (const failed of [false, true]) {
  test(`new typing survives a ${failed ? "failed read" : "confirmed duplicate"}`, async () => {
    const c = queue()
    c.input.queueAuthority.refresh = async () => {
      c.chat.agentPrompt = "new text"
      c.render()
      if (failed) throw Error("offline")
      c.set(completed)
    }
    assert.equal(await c.render().handleQueueAgentPrompt(null), undefined)
    assert.equal(c.queued.length, 0)
    assert.equal(c.chat.agentPrompt, "new text")
  })
}

test("ordinary follow-ups and retries do not add a queue read", async () => {
  for (const retry of [false, true]) {
    const c = queue(retry ? [old] : [])
    assert.equal(await c.render().handleQueueAgentPrompt(null, words, undefined, retry ? { reuseDraft: old } : {}), true)
    assert.equal(c.reads(), 0)
    assert.equal(c.queued.length, 1)
    if (retry) assert.equal(c.queued[0].id, old.id)
  }
})

test("a kept message asks the queue under its own identity, even beside its own waiting row", async () => {
  const c = queue([old])
  assert.equal(await c.render().handleQueueAgentPrompt(null, words, undefined, { draftId: old.id }), true)
  assert.deepEqual(c.queued.map(draft => draft.id), [old.id])
  assert.equal(c.reads(), 0)
})

test("a deferred queue read from A cannot announce a duplicate in B or send there, and A can retry", async () => {
  const c = queue()
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const active = { current: "ws:conv" }
  const other = { ...c.chat, agentPrompt: "draft in B", queuedPrompts: [] }
  c.input.queueAuthority.refresh = async () => {
    started.resolve()
    await gate.promise
  }
  const controller = c.render()
  const fixture = createAgentChatSubmitFixture({
    followUp: {
      activeConversationKeyRef: active,
      getConversationChatState: key => key === "ws:conv" ? c.chat : other,
      dispatchChatActionForConversation: (key, action) => {
        assert.equal(key, "ws:conv")
        c.input.dispatch(action)
      },
      handleQueueAgentPrompt: controller.handleQueueAgentPrompt,
    },
  })
  const pending = fixture.followUpActions.queueFollowUpPrompt("queue_not_empty", words, null, undefined)
  await started.promise
  active.current = "ws:other"
  c.set(null) // captureExpectation refuses an inactive scope
  gate.resolve()
  assert.equal(await pending, "refused")
  assert.equal(c.queued.length, 0)
  assert.equal(other.agentPrompt, "draft in B")
  assert.equal(readAgentChatLostFollowUps("ws", "other").length, 0)
  const lost = readAgentChatLostFollowUps("ws", "conv")
  assert.deepEqual(lost.map(item => item.words), [words])
  active.current = "ws:conv"
  c.set(completed)
  c.rows.current = []
  assert.equal(sendAgentChatLostFollowUpAgain(lost[0].id), true)
  assert.equal(sendAgentChatLostFollowUpAgain(lost[0].id), false)
  assert.deepEqual(c.queued.map(draft => draft.body), [words])
  assert.equal(c.queued[0].id, lost[0].send.draftId, "Send again asks under the identity the bubble kept")
  assert.equal(readAgentChatLostFollowUps("ws", "conv").length, 0)
  assert.deepEqual(c.errors.filter(Boolean), [], "B never receives an error from A's expired scope")
})
