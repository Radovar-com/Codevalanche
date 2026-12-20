/**
 * THE QUEUE TOOK IT, THE ANSWER WAS LOST: ONE ROW, ONE RUN.
 *
 * Rebuilt 23 Nov 2026 (audit Sol, CF05). The scenario this guards used to drive
 * the Node prompt-queue route, deleted with the Node route layer on 4 Nov
 * (5151414785); its guard kept calling the deleted file and failed with
 * "Could not find". The queue now lives in the native runtime
 * (codevalanche-agent-control/src/queue.rs). This scenario drives the Studio's
 * REAL durable door (`enqueueAgentChatQueuedPromptDurably`) against a queue
 * that keeps the native contract the door relies on: the idempotency key is
 * checked BEFORE the sequence, the same key answers from its record, a stale
 * sequence applies nothing. Only the network is doubled, and it loses or
 * garbles answers exactly where a real connection reset does.
 */
import assert from "node:assert/strict"
import test from "node:test"
import { enqueueAgentChatQueuedPromptDurably, type QueueAuthoritySnapshot } from "../../app/studio/_components/containers/agentChatQueueAuthorityClient.ts"

type Fault = "none" | "lose_before_apply" | "lose_after_apply" | "garble_after_apply" | "garble_after_apply_reads_fail" | "refuse_invalid_payload"
type Draft = Parameters<typeof enqueueAgentChatQueuedPromptDurably>[0]["draft"]

type Post = { idempotencyKey: string; expectedSequence: number; expectedGeneration: string; conversationId: string; payload: Draft }

function nativeQueue(scope: { workspaceId: string; conversationId: string }, { consumeAfterApply = false, noReceipts = false } = {}) {
  const rows: QueueAuthoritySnapshot["rows"] = []
  const recorded = new Map<string, { payload: Draft; snapshot: QueueAuthoritySnapshot }>()
  const reads: Array<{ generation: string | null; receiptKey: string | null; receipt: { sequence: number } | null; snapshot: QueueAuthoritySnapshot }> = []
  const posts: Post[] = []
  const methods: string[] = []
  let sequence = 0
  const state = { next: "none" as Fault, readsFail: false }
  const snapshot = (): QueueAuthoritySnapshot => ({ ...scope, queueGeneration: "pqg_native", sequence, rows: [...rows], claims: [], steering: [] })
  const apply = (body: Post) => {
    const prior = recorded.get(body.idempotencyKey)
    if (prior) return JSON.stringify(prior.payload) === JSON.stringify(body.payload)
      ? { ok: true, snapshot: prior.snapshot }
      : { ok: false, reason: "idempotency_conflict" }
    if (body.expectedSequence !== sequence) return { ok: false, reason: "queue_sequence_stale", snapshot: snapshot() }
    sequence += 1
    rows.push({ rowId: `pqr_${rows.length + 1}`, revision: 1, snapshotSha256: "a".repeat(64), actor: "user",
      createdAt: "2026-11-23T12:00:00.000Z", updatedAt: "2026-11-23T12:00:00.000Z", idempotencyKey: body.idempotencyKey,
      payload: body.payload } as QueueAuthoritySnapshot["rows"][number])
    const accepted = snapshot()
    recorded.set(body.idempotencyKey, { payload: body.payload, snapshot: accepted })
    if (consumeAfterApply) {
      rows.pop()
      sequence += 2 // The native worker claimed and settled the accepted row before the next read.
    }
    return { ok: true, snapshot: accepted }
  }
  const fetchImpl = async (target: string | URL, init?: RequestInit) => {
    const url = new URL(target, "https://queue.invalid")
    assert.equal(url.pathname, `/api/codevalanche/workspaces/${scope.workspaceId}/prompt-queue`)
    const method = init?.method ?? "GET"
    methods.push(method)
    if (method === "GET") {
      if (state.readsFail) throw new TypeError("network: the queue could not be read")
      assert.equal(url.searchParams.get("conversationId"), scope.conversationId)
      const generation = url.searchParams.get("observedGeneration")
      const receiptKey = url.searchParams.get("enqueueReceiptKey")
      const current = snapshot()
      const durable = !noReceipts && receiptKey && generation === current.queueGeneration ? recorded.get(receiptKey) : undefined
      const receipt = durable ? { sequence: durable.snapshot.sequence } : null
      reads.push({ generation, receiptKey, receipt, snapshot: current })
      return Response.json({ ok: true, snapshot: current, ...(receiptKey ? { enqueueReceipt: receipt } : {}) })
    }
    assert.equal(method, "POST")
    const body = JSON.parse(String(init?.body)) as Post
    posts.push(body)
    const fault = state.next
    state.next = "none"
    if (fault === "lose_before_apply") throw new TypeError("network: reset before the queue read it")
    if (fault === "refuse_invalid_payload") return Response.json({ ok: false, reason: "invalid_payload" }, { status: 400 })
    const answer = apply(body)
    if (fault === "lose_after_apply") throw new TypeError("network: reset after the queue applied it")
    if (fault === "garble_after_apply" || fault === "garble_after_apply_reads_fail") {
      if (fault === "garble_after_apply_reads_fail") state.readsFail = true
      return new Response("<html>bad gateway</html>", { status: 200 })
    }
    return Response.json(answer, { status: answer.ok ? 200 : 409 })
  }
  return { state, rows, recorded, methods, posts, reads, fetchImpl: fetchImpl as typeof fetch }
}

function draft(id: string, conversationId: string): Draft {
  return { queuePayloadVersion: 2, id, conversationId, body: `Step ${id}.`, createdAt: "2026-11-23T12:00:00.000Z",
    attachments: [], modelId: "codex:gpt-5", reasoningEffort: null, mode: "write" } as unknown as Draft
}

const scope = { workspaceId: "cws_lost", conversationId: "cwc_lost" }

test("an answer lost after the queue applied it is admitted, and the resend adds no second row", async () => {
  const queue = nativeQueue(scope)
  queue.state.next = "lose_after_apply"
  assert.deepEqual(await enqueueAgentChatQueuedPromptDurably({ ...scope, draft: draft("d1", scope.conversationId), fetchImpl: queue.fetchImpl }), { status: "admitted" })
  assert.deepEqual(await enqueueAgentChatQueuedPromptDurably({ ...scope, draft: draft("d1", scope.conversationId), fetchImpl: queue.fetchImpl }), { status: "admitted" })
  assert.equal(queue.rows.length, 1)
})

test("a lost answer is admitted by the row still present in the queue when no durable receipt can be read", async () => {
  // The queue's receipt is the first evidence; a row visible in the rows, claims or steering lists is the second. Without
  // this case nothing proved the second one, and the mutation guard (CF05) could not see it removed.
  const queue = nativeQueue(scope, { noReceipts: true })
  queue.state.next = "lose_after_apply"
  assert.deepEqual(await enqueueAgentChatQueuedPromptDurably({ ...scope, draft: draft("d-present", scope.conversationId), fetchImpl: queue.fetchImpl }), { status: "admitted" })
  assert.equal(queue.rows.length, 1)
})

test("an unreadable answer after the queue applied it is settled by reading the queue: admitted", async () => {
  const queue = nativeQueue(scope)
  queue.state.next = "garble_after_apply"
  assert.deepEqual(await enqueueAgentChatQueuedPromptDurably({ ...scope, draft: draft("d2", scope.conversationId), fetchImpl: queue.fetchImpl }), { status: "admitted" })
  assert.equal(queue.rows.length, 1)
})

test("a lost enqueue answer is admitted by its durable receipt after the native queue consumed the row", async t => {
  const queue = nativeQueue(scope, { consumeAfterApply: true })
  const submitted = draft("consumed", scope.conversationId)
  queue.state.next = "lose_after_apply"
  const result = await enqueueAgentChatQueuedPromptDurably({ ...scope, draft: submitted, fetchImpl: queue.fetchImpl })
  assert.deepEqual(queue.methods, ["GET", "POST", "GET"])
  const [post] = queue.posts
  assert.match(post.idempotencyKey, /^pqi_enqueue_[a-f0-9]{9,16}$/u)
  assert.deepEqual(post.payload, submitted)
  assert.equal(queue.recorded.get(post.idempotencyKey)?.snapshot.sequence, 1)
  const read = queue.reads.at(-1)!
  assert.deepEqual([read.snapshot.rows, read.snapshot.claims, read.snapshot.steering], [[], [], []])
  assert.equal(read.snapshot.sequence, 3)
  t.diagnostic(JSON.stringify({ result, methods: queue.methods, key: post.idempotencyKey, recovery: {
    generation: read.generation, receiptKey: read.receiptKey, receipt: read.receipt, sequence: read.snapshot.sequence,
  } }))
  assert.deepEqual(result, { status: "admitted" }, "the consumed row was durably admitted")
  assert.deepEqual({ generation: read.generation, receiptKey: read.receiptKey, receipt: read.receipt },
    { generation: post.expectedGeneration, receiptKey: post.idempotencyKey, receipt: { sequence: 1 } })
})

test("an empty queue without a matching receipt after a lost answer is unknown", async () => {
  const queue = nativeQueue(scope)
  queue.state.next = "lose_before_apply"
  const result = await enqueueAgentChatQueuedPromptDurably({ ...scope, draft: draft("d3", scope.conversationId), fetchImpl: queue.fetchImpl })
  assert.deepEqual(queue.methods, ["GET", "POST", "GET"])
  assert.equal(queue.rows.length, 0)
  assert.equal(queue.recorded.size, 0)
  assert.equal(queue.reads.at(-1)?.receipt, null)
  assert.equal(result.status, "unknown")
  assert.equal(queue.reads.at(-1)?.receiptKey, queue.posts[0].idempotencyKey)
})

test("an explicit server refusal stays refused without looking up an enqueue receipt", async () => {
  const queue = nativeQueue(scope)
  queue.state.next = "refuse_invalid_payload"
  assert.deepEqual(await enqueueAgentChatQueuedPromptDurably({ ...scope, draft: draft("invalid", scope.conversationId), fetchImpl: queue.fetchImpl }),
    { status: "refused", reason: "invalid_payload" })
  assert.equal(queue.posts.length, 1)
  assert.ok(queue.reads.every(read => read.receiptKey === null))
  assert.equal(queue.recorded.size, 0)
})

test("the receipt of a different payload cannot overturn an explicit key conflict", async () => {
  const queue = nativeQueue(scope, { consumeAfterApply: true })
  const original = draft("same-key", scope.conversationId)
  assert.deepEqual(await enqueueAgentChatQueuedPromptDurably({ ...scope, draft: original, fetchImpl: queue.fetchImpl }), { status: "admitted" })
  const conflicting = { ...original, body: "Different text under the same key." }
  assert.deepEqual(await enqueueAgentChatQueuedPromptDurably({ ...scope, draft: conflicting, fetchImpl: queue.fetchImpl }),
    { status: "refused", reason: "idempotency_conflict" })
  assert.deepEqual(queue.posts.map(post => post.payload), [original, conflicting])
  const key = queue.posts[0].idempotencyKey
  assert.equal(queue.posts[1].idempotencyKey, key)
  assert.deepEqual(queue.recorded.get(key)?.payload, original)
  assert.equal(queue.rows.length, 0)
  assert.ok(queue.reads.every(read => read.receiptKey === null))
})

test("an unreadable answer and an unreadable queue is unknown, never 'not sent'", async () => {
  const queue = nativeQueue(scope)
  queue.state.next = "garble_after_apply_reads_fail"
  assert.deepEqual(await enqueueAgentChatQueuedPromptDurably({ ...scope, draft: draft("d4", scope.conversationId), fetchImpl: queue.fetchImpl }), { status: "unknown" })
  assert.equal(queue.rows.length, 1)
})

test("a stale sequence is retried under the same key and adds exactly one row", async () => {
  const queue = nativeQueue(scope)
  await enqueueAgentChatQueuedPromptDurably({ ...scope, draft: draft("d5", scope.conversationId), fetchImpl: queue.fetchImpl })
  await enqueueAgentChatQueuedPromptDurably({ ...scope, draft: draft("d6", scope.conversationId), fetchImpl: queue.fetchImpl })
  assert.deepEqual(queue.rows.map(row => row.payload.id), ["d5", "d6"])
})
