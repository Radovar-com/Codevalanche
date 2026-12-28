import assert from "node:assert/strict"
import test from "node:test"
import {
  publishAgentChatQueueSnapshotObservation,
  startAgentChatQueueRefreshTriggers,
  submitQueueIntent,
  submitQueuedSteerIntent,
  subscribeAgentChatQueueSnapshotObservations,
} from "../../app/studio/_components/containers/agentChatQueueAuthorityClient.ts"

const scope = { workspaceId: "cws_test", conversationId: "cwc_test" }
const expected = { queueGeneration: "pqg_0", sequence: 0 }
const snapshot = {
  ...scope, ...expected, rows: [], claims: [], migration: null, capabilities: { liveInterjection: false },
}

test("a truncated accepted steer takes the lost-response path exactly once", async () => {
  const request = { ...scope, runId: "run", rowId: "pqr_fixture", promptId: "prompt", deliveryId: "d" }
  let posts = 0
  await assert.rejects(submitQueuedSteerIntent({
    ...request, fetchImpl: async () => { posts++; return new Response("private-body") },
  }), SyntaxError)
  assert.equal(posts, 1)
  const refused = await submitQueuedSteerIntent({
    ...request, fetchImpl: async () => Response.json({ status: "refused", reason: "server-reason" }, { status: 409 }),
  })
  assert.equal(refused.result.status, "refused")
  assert.equal(refused.result.reason, "server-reason")
  assert.equal(performance.getEntriesByName("codevalanche.fallback.queue.steer").length, 1)
  assert.doesNotMatch(JSON.stringify(performance.getEntriesByType("mark")), /private-body|pqr_fixture/)
})

test("an unreadable mutation and failed reconciliation never confirm a refusal", async () => {
  let calls = 0
  const result = await submitQueueIntent({
    ...scope, expected, intent: { kind: "pause" }, idempotencyKey: "test",
    fetchImpl: async () => {
      if (++calls === 1) return new Response("{")
      throw new Error("private-path")
    },
  })
  assert.equal(calls, 2)
  assert.equal(result.ok, false)
  assert.equal(result.definite, false)
  assert.equal(result.snapshot, null)
  assert.equal(performance.getEntriesByName("codevalanche.fallback.queue.snapshot").length, 1)
})

test("one broken view cannot starve the next or expose a queue payload", () => {
  const received: number[] = []
  const first = subscribeAgentChatQueueSnapshotObservations(() => { throw new Error("private-note") })
  const second = subscribeAgentChatQueueSnapshotObservations(value => received.push(value.snapshot.sequence))
  try {
    for (const sequence of [1, 2]) publishAgentChatQueueSnapshotObservation({ ...scope, snapshot: { ...snapshot, sequence } })
    assert.deepEqual(received, [1, 2])
    assert.equal(performance.getEntriesByName("codevalanche.fallback.queue.observer").length, 1)
    assert.doesNotMatch(JSON.stringify(performance.getEntriesByType("mark")), /private-note/)
  } finally { first(); second() }
})

test("a synchronous failure releases the wake slot and the next refresh still runs", async () => {
  let calls = 0
  let wake!: () => unknown
  const dispose = startAgentChatQueueRefreshTriggers({
    conversationKey: "cws_test:cwc_test",
    refresh() {
      if (++calls === 1) throw new Error("private-refresh")
      return Promise.resolve()
    },
    waitsUnclaimed: () => false,
    subscribeWake(listener) { wake = listener; return () => {} },
  })
  try { await wake(); await wake() } finally { dispose() }
  await wake()
  assert.equal(calls, 2)
  assert.equal(performance.getEntriesByName("codevalanche.fallback.queue.refresh").length, 1)
})
