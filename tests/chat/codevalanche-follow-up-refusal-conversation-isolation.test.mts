import assert from "node:assert/strict"
import test from "node:test"
import { createAgentChatSubmitFixture } from "../_helpers/agentChatSubmitFixture.mts"
import { readAgentChatLostFollowUps } from "../../app/studio/_components/containers/agentChatLostFollowUps.ts"

// Steering stage 4 (owner mockup, 24 Oct 2026, point 5): a refused message is no longer put back
// into the box; it stays in ITS conversation as a lost bubble with Send again, and the box is left alone.
const lostWords = (conversationId: string) => readAgentChatLostFollowUps("ws", conversationId).map(item => item.words)
const lostIdentity = (conversationId: string) => readAgentChatLostFollowUps("ws", conversationId).at(-1)?.send.draftId

// Drives the real production factory through the repository's typed fixture.
// No source-text assertions or sliced/reconstructed production functions.
function scenario() {
  const seed = createAgentChatSubmitFixture()
  const origin = seed.ports.getActiveRunContext().conversationKey
  const other = "ws:other"
  const active = { current: origin }
  const boxes = new Map([[origin, "message from A"], [other, "draft of B"]])
  const attempted = { ...seed.draft, id: "attempt_A", body: "message from A" }
  const unconfirmed = { current: new Map() }
  let release!: (accepted: boolean) => void
  let fail!: (reason: Error) => void
  const response = new Promise<boolean>((resolve, reject) => { release = resolve; fail = reject })
  const patched: string[] = []
  const fixture = createAgentChatSubmitFixture({
    followUp: {
      activeConversationKeyRef: active,
      getConversationChatState: key => ({ ...seed.entryPorts.chat, agentPrompt: boxes.get(key) ?? "" }),
      agentChatRunActivity: { isRunning: true },
      dispatchChatActionForConversation: (key, action) => {
        if (action.type === "chat/setPrompt") boxes.set(key, action.prompt)
      },
      patchActiveComposerDraft: patch => { if (typeof patch.body === "string") patched.push(patch.body) },
      unconfirmedFollowUpsRef: unconfirmed,
      handleQueueAgentPrompt: (_fast, _message, _captured, options) => {
        options?.onAttempted?.(attempted)
        return response
      },
    },
  })
  return { origin, other, active, boxes, unconfirmed, release, fail, patched,
    send: () => fixture.followUpActions.queueFollowUpPrompt("run_starting", attempted.body, null, undefined) }
}

test("control: a refused handover in A restores A's message", { timeout: 1000 }, async () => {
  const s = scenario()
  const pending = s.send()
  assert.equal(s.boxes.get(s.origin), "", "handover clears the submitted words")
  const lostBefore = lostWords("conv").length
  s.release(false)
  assert.equal(await pending, "refused")
  assert.deepEqual(lostWords("conv").slice(lostBefore), ["message from A"], "A's refused message stays in A as a lost bubble")
  assert.equal(s.boxes.get(s.origin), "", "the box is left alone")
  assert.equal(s.boxes.get(s.other), "draft of B")
  assert.equal(lostIdentity("conv"), "attempt_A", "Send again on the bubble is about this very message")
  assert.equal(s.unconfirmed.current.size, 0, "the same words typed again are a new message")
})

test("H-Z04-01: refusing A after switching to B must restore A, preserving B", { timeout: 1000 }, async () => {
  const s = scenario()
  const pending = s.send()
  s.active.current = s.other
  const lostBefore = lostWords("conv").length
  s.release(false)
  assert.equal(await pending, "refused")
  assert.equal(s.boxes.get(s.other), "draft of B", "A's refused message must not enter B's composer")
  assert.deepEqual(lostWords("conv").slice(lostBefore), ["message from A"], "A must retain its unsent message")
  assert.deepEqual(lostWords("other"), [], "nor become a lost bubble in B")
  assert.equal(lostIdentity("conv"), "attempt_A")
  assert.equal(s.unconfirmed.current.size, 0)
})

test("H-Z04-01: unknown handover stays indexed by A after switching to B", { timeout: 1000 }, async () => {
  const s = scenario()
  const pending = s.send()
  s.active.current = s.other
  s.fail(new Error("synthetic transport outcome unknown"))
  assert.equal(await pending, "refused")
  assert.equal(s.unconfirmed.current.get(s.origin)?.id, "attempt_A", "retry identity belongs to A's exact handover")
  assert.equal(s.unconfirmed.current.has(s.other), false)
  assert.equal(s.boxes.get(s.other), "draft of B")
})

test("a different queued message cannot retire the key of a handover whose response was lost", async () => {
  const seed = createAgentChatSubmitFixture()
  const firstResponse = Promise.withResolvers<boolean>()
  const received: string[] = []
  const fixture = createAgentChatSubmitFixture({ followUp: {
    handleQueueAgentPrompt: (_fast, body, _captured, options) => {
      const draft = options?.reuseDraft ?? { ...seed.draft, body, id: `queue-${received.length + 1}` }
      received.push(draft.id)
      options?.onAttempted?.(draft)
      return received.length === 1 ? firstResponse.promise : Promise.resolve(true)
    },
  } })
  const send = (message: string) => fixture.followUpActions.queueFollowUpPrompt("run_live", message, null, undefined)
  const first = send("First queued message")
  const next = send("Unrelated second message")
  firstResponse.reject(new Error("response lost after enqueue"))
  assert.equal(await first, "refused")
  assert.equal(await next, "accepted")
  assert.equal(await send("First queued message"), "accepted")
  assert.equal(await send("First queued message"), "accepted")
  assert.deepEqual(received, ["queue-1", "queue-2", "queue-1", "queue-4"])
})
