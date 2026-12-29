/**
 * 1.1.70 external review, the queue: #13 Stop pressed while messages wait
 * after a failed run makes them the person's own Stop (they no longer start
 * by themselves with the next turn); #14 a late Steer refusal never lifts
 * a Stop pressed meanwhile (the resume holds only for the failed-run pause).
 */
import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import fs from "node:fs"
import test from "node:test"

import {
  pauseAgentChatConversationQueue,
  type QueueAuthoritySnapshot,
} from "../../app/studio/_components/containers/agentChatQueueAuthorityClient.ts"
import type { StudioChatPromptDraft } from "../../app/studio/_state/studioReducer.ts"

function snapshot(sequence: number, reason?: "stopped" | "previous_failed"): QueueAuthoritySnapshot {
  return {
    workspaceId: "ws-r6", conversationId: "conv-r6", queueGeneration: "pqg_r6", sequence,
    ...(reason ? { dispatchPaused: true, dispatchPauseReason: reason } : {}),
    rows: [{
      rowId: "pqr_held", revision: 1, snapshotSha256: "a".repeat(64), actor: "user",
      createdAt: "2026-11-17T19:00:00.000Z", updatedAt: "2026-11-17T19:00:00.000Z", idempotencyKey: "k_held",
      payload: { id: "held", body: "held", createdAt: "2026-11-17T19:00:00.000Z", attachments: [], modelId: "fixture", mode: "write", reasoningEffort: null } as unknown as StudioChatPromptDraft,
    }],
    claims: [], migration: null, capabilities: { liveInterjection: true },
  } as QueueAuthoritySnapshot
}

function route(get: QueueAuthoritySnapshot, post: QueueAuthoritySnapshot, posted: unknown[]) {
  return (async (_url: string | URL, init?: RequestInit) => {
    const isPost = (init?.method ?? "GET") === "POST"
    if (isPost) posted.push(JSON.parse(String(init?.body)))
    return new Response(JSON.stringify({ ok: true, snapshot: isPost ? post : get }), { status: 200 })
  }) as typeof fetch
}

test("#13: Stop turns messages held after a failed run into the person's own Stop", async () => {
  const posted: Array<{ kind?: string }> = []
  const answer = await pauseAgentChatConversationQueue({
    workspaceId: "ws-r6", conversationId: "conv-r6",
    fetchImpl: route(snapshot(4, "previous_failed"), snapshot(5, "stopped"), posted),
  })
  assert.deepEqual(posted.map((intent) => intent.kind), ["pause"], "one pause sent")
  assert.equal(answer.dispatchPauseReason, "stopped")
})

test("#13: a queue Stop already paused is left as it is", async () => {
  const posted: unknown[] = []
  const answer = await pauseAgentChatConversationQueue({
    workspaceId: "ws-r6", conversationId: "conv-r6",
    fetchImpl: route(snapshot(4, "stopped"), snapshot(5, "stopped"), posted),
  })
  assert.equal(posted.length, 0)
  assert.equal(answer.sequence, 4)
})

test("#14: the held messages' resume holds only for the failed-run pause, and says nothing when a Stop won", () => {
  const hook = fs.readFileSync("app/studio/_components/containers/agentChatQueueAuthorityHook.ts", "utf8")
  assert.match(hook, /resumeHeld: async \(\) => \(await sendOutcome\(\{ kind: "resume", onlyIfPausedFor: "previous_failed" \}/u)
  assert.match(hook, /onRefusalNotice: \(\) => undefined/u)
  const client = fs.readFileSync("app/studio/_components/containers/agentChatQueueAuthorityClient.ts", "utf8")
  assert.match(client, /onlyIfPausedFor: input\.intent\.onlyIfPausedFor/u, "sent to the server")
  const container = fs.readFileSync("app/studio/_components/containers/useAgentChatDelivery.ts", "utf8")
  assert.match(container, /resume: queueAuthority\.resumeHeld \}\)/u)
})
