import assert from "node:assert/strict"
import test from "node:test"
import { createCodevalancheStudioProjectsAttentionStore } from "../../app/studio/_components/codevalancheStudioProjectsAttentionStore.ts"
import { ProjectsAttentionDiscoverySchema } from "../../lib/projects/codevalancheProjectsAttentionView.ts"

const descriptor = (conversationId = "room") => {
  const path = "/api/codevalanche/workspaces/ws/projects/attention"
  const query = "?conversationId=" + encodeURIComponent(conversationId)
  return { scopeKey: "missions:ws:room", workspaceId: "ws", conversationId, readUrl: path + query, streamUrl: path + "/stream" + query }
}
const settle = () => new Promise(resolve => setImmediate(resolve))
const frame = revision => "data: " + JSON.stringify({ registryRevision: revision, materializationRevision: revision }) + "\r\n\r\n"

function watch(t, status = 200, type = "text/event-stream; charset=utf-8") {
  const d = descriptor(), reads = [], timers = new Map(), streams = []
  let cancelled = 0
  const headers = { "content-type": type }
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === d.streamUrl) {
      assert.equal(init?.method ?? "GET", "GET")
      const body = new ReadableStream({
        start(stream) { streams.push(stream) },
        cancel() { cancelled++ },
      })
      return new Response(body, { status, headers })
    }
    assert.equal(url, d.readUrl)
    const result = Promise.withResolvers()
    reads.push(() => result.resolve(Response.json({ ok: true, registryRevision: reads.length, materializationRevision: reads.length, blocks: [] })))
    return result.promise
  })
  const clock = { schedule: (fn, ms) => { timers.set(fn, ms); return fn }, cancel: fn => timers.delete(fn) }
  const store = createCodevalancheStudioProjectsAttentionStore(d, undefined, clock)
  const release = store.subscribe(() => {})
  t.after(release)
  const push = value => streams.at(-1).enqueue(new TextEncoder().encode(value))
  return { reads, streams, timers, store, push, cancelled: () => cancelled, release }
}

for (const [status, type] of [[202, "text/event-stream"], [206, "text/event-stream"], [200, "application/json"]]) {
  test("a read completing after a refused stream remains stale: " + status + " " + type, async t => {
    const { reads, timers, store, cancelled } = watch(t, status, type)
    await settle()
    assert.equal(reads.length, 1)
    reads[0]()
    await settle()
    assert.equal(store.getSnapshot().phase, "stale")
    assert.equal(store.getSnapshot().view.registryRevision, 1)
    assert.equal(timers.size, 1)
    assert.equal(cancelled(), 1)
  })
}

test("a late hint cannot repair a lost subscription, a new stream can", async t => {
  const { reads, streams, store, timers } = watch(t)
  await settle()
  streams[0].close()
  await settle()
  reads[0]()
  await settle()
  assert.equal(store.getSnapshot().phase, "stale")
  // onReady queued a catch-up read while the first was pending.
  assert.equal(reads.length, 2)
  reads[1]()
  await settle()
  assert.equal(store.getSnapshot().phase, "stale")
  const [retry] = timers.keys()
  timers.delete(retry)
  retry()
  await settle()
  reads[2]()
  await settle()
  reads[3]?.()
  await settle()
  assert.equal(store.getSnapshot().phase, "ready")
  assert.equal(streams.length, 2)
  assert.equal(timers.size, 0)
})

test("fragmented hints refresh once, a released view has no active reader", async t => {
  const { reads, store, push, cancelled, release, timers } = watch(t, 200, "TEXT/EVENT-STREAM; charset=UTF-8")
  await settle()
  reads[0]()
  await settle()
  reads[1]?.()
  await settle()
  const before = reads.length
  push(": keepalive\n\n" + frame(9).slice(0, -2))
  await settle()
  assert.equal(reads.length, before)
  push("\r\n")
  await settle()
  assert.equal(reads.length, before + 1)
  release()
  reads.at(-1)()
  await settle()
  assert.equal(store.getSnapshot().view, null)
  assert.equal(cancelled(), 1)
  assert.equal(timers.size, 0)
})

test("attention conversation identifiers use the engine's scalar limit on discovery", () => {
  assert.ok(ProjectsAttentionDiscoverySchema.safeParse(descriptor("🟢".repeat(140) + "a".repeat(116))).success)
  assert.equal(ProjectsAttentionDiscoverySchema.safeParse(descriptor("🟢".repeat(140) + "a".repeat(117))).success, false)
})
