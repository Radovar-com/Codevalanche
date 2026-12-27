import assert from "node:assert/strict"
import test from "node:test"
import { pauseAgentChatConversationQueue, submitQueueIntent } from "../../app/studio/_components/containers/agentChatQueueAuthorityClient.ts"

// The engine applies an intent aimed at "draft-new" to the conversation the draft has just become
// (queue.rs, `draft_queue_route`) and answers with that conversation's queue.
const destination = "cwc_idem_" + "a".repeat(48)
const queue = (conversationId: string, extra: Record<string, unknown> = {}) => ({
  workspaceId: "cw_a", conversationId, queueGeneration: "pqg_a1", sequence: 3, dispatchPaused: false,
  rows: [], claims: [], steering: [], migration: null, legacyConflict: null,
  capabilities: { liveInterjection: false }, ...extra,
})
const answer = (snapshot: unknown) => Response.json({ ok: true, snapshot })

const remove = (snapshot: unknown, conversationId = "draft-new") => submitQueueIntent({
  workspaceId: "cw_a", conversationId, expected: { queueGeneration: "pqg_a1", sequence: 2 },
  intent: { kind: "remove", rowId: "pqr_1" }, idempotencyKey: "pqi_remove_1",
  fetchImpl: async (_url, init) => answer(init?.method === "POST" ? snapshot : queue(conversationId)),
})

test("removing a waiting message is not called a failure when its draft has just become a conversation", async () => {
  const outcome = await remove(queue(destination))
  assert.equal(outcome.ok, true)
  assert.equal(outcome.snapshot?.conversationId, destination)
})

test("Stop on a draft that has just become a conversation says the queue is paused", async () => {
  const paused = await pauseAgentChatConversationQueue({ workspaceId: "cw_a", conversationId: "draft-new",
    fetchImpl: async (_url, init) => answer(init?.method === "POST"
      ? queue(destination, { dispatchPaused: true, dispatchPauseReason: "stopped" }) : queue("draft-new")) })
  assert.equal(paused.dispatchPauseReason, "stopped")
})

test("another conversation's queue still confirms nothing", async () => {
  assert.equal((await remove(queue(destination), "cwc_b")).ok, false)
  assert.equal((await remove(queue("cwc_other"))).ok, false)
  assert.equal((await remove({ ...queue(destination), workspaceId: "cw_b" })).ok, false)
})
