import assert from "node:assert/strict"
import test from "node:test"
import { createHash } from "node:crypto"
import { createBrowserRemoteStreams } from "../../lib/browser-remote/browserRemoteStreams.ts"

class Visibility {
  hidden = false
  listeners = new Set<() => void>()
  addEventListener(_type: "visibilitychange", listener: () => void) { this.listeners.add(listener) }
  removeEventListener(_type: "visibilitychange", listener: () => void) { this.listeners.delete(listener) }
  set(hidden: boolean) { this.hidden = hidden; for (const listener of [...this.listeners]) listener() }
}
class Clock {
  delays: number[] = []
  pending = new Set<{ finish(): void }>()
  wait = (ms: number, signal: AbortSignal): Promise<void> => {
    signal.throwIfAborted(); this.delays.push(ms)
    return new Promise((resolve, reject) => {
      const cleanup = () => { this.pending.delete(entry); signal.removeEventListener("abort", aborted) }
      const entry = { finish: () => { cleanup(); resolve() } }
      const aborted = () => { cleanup(); reject(new DOMException("Clock aborted", "AbortError")) }
      this.pending.add(entry); signal.addEventListener("abort", aborted, { once: true })
    })
  }
  advance() { const entry = this.pending.values().next().value; assert.ok(entry, "one real poll delay must be pending"); entry.finish() }
}
async function until(check: () => boolean) {
  for (let tick = 0; tick < 100 && !check(); tick++) await new Promise<void>(resolve => setImmediate(resolve))
  assert.ok(check(), "controlled source must reach the expected boundary without a wall-clock timeout")
}
async function flush() { for (let tick = 0; tick < 3; tick++) await new Promise<void>(resolve => setImmediate(resolve)) }
const runId = "pc-run"
const event = (seq: number, kind = "tool.stdout") => ({ v: 1, runId, seq, at: "2026-10-13T17:51:27Z", kind, payload: {} })
const page = (afterSeq: number, events: ReturnType<typeof event>[] = [], status = "running", headSeq = afterSeq + events.length) => Response.json({
  requestId: "pc-page", ok: true, runId, state: { status }, page: { v: 1, afterSeq, nextAfterSeq: afterSeq + events.length, headSeq, complete: afterSeq + events.length === headSeq, events },
})
const observe = `/api/codevalanche-desktop/agent/runs/${runId}/events/stream?afterSeq=0`

test("empty heads back off 1s to 10s, actual events reset pacing, real cursor and PC terminal stay intact", async t => {
  const clock = new Clock(), visibility = new Visibility(), cursors: number[] = []
  const source = createBrowserRemoteStreams(async (input, init) => {
    assert.notEqual(init?.method, "POST")
    const after = Number(new URL(String(input), "https://viewer.test").searchParams.get("afterSeq")); cursors.push(after)
    if (cursors.length <= 6 || cursors.length === 8) return page(after)
    return cursors.length === 7 ? page(after, [event(1)]) : page(after, [event(2, "run.finished")], "finished")
  }, { visibility, waitForPoll: clock.wait })
  const reader = (await source(observe)).body!.getReader()
  t.after(async () => { await reader.cancel().catch(() => undefined); reader.releaseLock() })
  const first = reader.read()
  for (let index = 0; index < 6; index++) { await until(() => clock.delays.length === index + 1); clock.advance() }
  await until(() => clock.delays.length === 7)
  assert.match(new TextDecoder().decode((await first).value), /event: agent_event/)
  clock.advance(); await until(() => clock.delays.length === 8); clock.advance()
  assert.match(new TextDecoder().decode((await reader.read()).value), /"seq":2/)
  assert.match(new TextDecoder().decode((await reader.read()).value), /event: observe_end/)
  assert.equal((await reader.read()).done, true)
  assert.deepEqual(clock.delays, [1000, 2000, 4000, 8000, 10000, 10000, 1000, 1000])
  assert.deepEqual(cursors, [0, 0, 0, 0, 0, 0, 0, 1, 1])
  assert.equal(clock.pending.size, 0); assert.equal(visibility.listeners.size, 0)
})

test("hidden document pauses initial reads and interrupts a poll timer; visible resumes same cursor and cancel removes listeners", async t => {
  const clock = new Clock(), visibility = new Visibility(); visibility.hidden = true
  let reads = 0
  const source = createBrowserRemoteStreams(async input => { reads++; assert.match(String(input), /afterSeq=0/); return page(0) }, { visibility, waitForPoll: clock.wait })
  const reader = (await source(observe)).body!.getReader()
  t.after(async () => { await reader.cancel().catch(() => undefined); reader.releaseLock() })
  const pending = reader.read()
  await until(() => visibility.listeners.size === 1); assert.equal(reads, 0)
  visibility.set(false); await until(() => clock.pending.size === 1); assert.equal(reads, 1)
  visibility.set(true); await until(() => clock.pending.size === 0 && visibility.listeners.size === 1)
  await flush(); assert.equal(reads, 1)
  visibility.set(false); await until(() => reads === 2 && clock.pending.size === 1)
  assert.deepEqual(clock.delays, [1000, 2000])
  visibility.set(true); await until(() => clock.pending.size === 0 && visibility.listeners.size === 1)
  await reader.cancel(); assert.equal((await pending).done, true)
  assert.equal(visibility.listeners.size, 0)
  visibility.set(false); await flush(); assert.equal(reads, 2)
})

test("caller abort while hidden stops pending demand without any read or fabricated SSE", async () => {
  const clock = new Clock(), visibility = new Visibility(); visibility.hidden = true
  const caller = new AbortController(); let reads = 0
  const source = createBrowserRemoteStreams(async () => { reads++; return page(0) }, { visibility, waitForPoll: clock.wait })
  const reader = (await source(observe, { signal: caller.signal })).body!.getReader()
  const pending = reader.read()
  await until(() => visibility.listeners.size === 1)
  caller.abort(); await assert.rejects(pending, { name: "AbortError" }); reader.releaseLock()
  assert.equal(reads, 0); assert.equal(clock.pending.size, 0); assert.equal(visibility.listeners.size, 0)
})

test("PC refusal after idle backoff closes observation without terminal fabrication or any additional read", async t => {
  const clock = new Clock(), visibility = new Visibility(), caller = new AbortController(); let reads = 0
  const source = createBrowserRemoteStreams(async () => ++reads < 3 ? page(0) : Response.json({ ok: false, error: "pc_refused" }, { status: 403 }), { visibility, waitForPoll: clock.wait })
  t.after(() => caller.abort())
  const text = (await source(observe, { signal: caller.signal })).text(); void text.catch(() => undefined)
  await until(() => clock.delays.length === 1); clock.advance()
  await until(() => clock.delays.length === 2); clock.advance()
  assert.match(await text, /event: error/); assert.doesNotMatch(await text, /observe_end|final_response|heartbeat/)
  assert.equal(reads, 3); assert.deepEqual(clock.delays, [1000, 2000]); assert.equal(visibility.listeners.size, 0)
})

test("valid detached202 never repeats POST, and hidden-to-visible reads finish only from the captured PC terminal", async t => {
  const clock = new Clock(), visibility = new Visibility(), caller = new AbortController(); visibility.hidden = true
  let posts = 0, reads = 0
  const source = createBrowserRemoteStreams(async (input, init) => {
    assert.match(String(input), /\/pc-run\//)
    if (init?.method === "POST") { posts++; return Response.json({ ok: true, accepted: true, detached: true, runId }, { status: 202 }) }
    return ++reads === 1 ? page(0) : page(0, [event(1, "run.finished")], "finished")
  }, { visibility, waitForPoll: clock.wait })
  t.after(() => caller.abort())
  const text = (await source(`/api/codevalanche-desktop/agent/runs/${runId}/run/stream`, { method: "POST", body: "{}", signal: caller.signal })).text(); void text.catch(() => undefined)
  await until(() => visibility.listeners.size === 1); assert.equal(posts, 1); assert.equal(reads, 0)
  visibility.set(false); await until(() => clock.pending.size === 1); clock.advance()
  assert.match(await text, /event: final_response/); assert.match(await text, /"status":"finished"/)
  assert.equal(posts, 1); assert.equal(reads, 2); assert.equal(clock.pending.size, 0); assert.equal(visibility.listeners.size, 0)
})

test("mismatched detached202 cannot read pages or become terminal after visibility resumes", async t => {
  const visibility = new Visibility(), clock = new Clock(), caller = new AbortController(); visibility.hidden = true
  let posts = 0, reads = 0
  const source = createBrowserRemoteStreams(async (_input, init) => {
    if (init?.method === "POST") { posts++; return Response.json({ ok: true, accepted: true, detached: true, runId: "other-run" }, { status: 202 }) }
    reads++; return page(0)
  }, { visibility, waitForPoll: clock.wait })
  t.after(() => caller.abort())
  const text = (await source(`/api/codevalanche-desktop/agent/runs/${runId}/run/stream`, { method: "POST", body: "{}", signal: caller.signal })).text(); void text.catch(() => undefined)
  await until(() => visibility.listeners.size === 1); visibility.set(false)
  assert.match(await text, /browser_remote_execution_receipt_invalid/); assert.doesNotMatch(await text, /final_response|agent_event/)
  assert.equal(posts, 1); assert.equal(reads, 0); assert.equal(clock.pending.size, 0)
})

test("data respects backpressure and incomplete pages are not polled ahead of stream demand", async t => {
  const clock = new Clock(), visibility = new Visibility(); let reads = 0
  const source = createBrowserRemoteStreams(async () => { reads++; return page(0, [event(1)], "running", 2) }, { visibility, waitForPoll: clock.wait })
  const response = await source(observe); t.after(() => response.body!.cancel())
  await until(() => reads === 1); await flush()
  assert.equal(reads, 1); assert.equal(clock.delays.length, 0)
  assert.equal(visibility.listeners.size, 0)
})

test("a real in-flight PC terminal closes while hidden without starting another poll", async t => {
  const clock = new Clock(), visibility = new Visibility(), caller = new AbortController()
  const reply = Promise.withResolvers<Response>(); let reads = 0
  const source = createBrowserRemoteStreams(async () => { reads++; return reply.promise }, { visibility, waitForPoll: clock.wait })
  t.after(() => caller.abort())
  const text = (await source(observe, { signal: caller.signal })).text(); void text.catch(() => undefined)
  await until(() => reads === 1); visibility.set(true); reply.resolve(page(0, [event(1, "run.finished")], "finished"))
  assert.match(await text, /observe_end/); assert.equal(reads, 1); assert.equal(clock.delays.length, 0); assert.equal(visibility.listeners.size, 0)
})

test("hidden document pauses detail GET too; visible resumes verified bytes without an invented cursor", async t => {
  const clock = new Clock(), visibility = new Visibility(), caller = new AbortController()
  const actualEvent = event(1), bytes = Buffer.from(JSON.stringify(actualEvent)), digest = createHash("sha256").update(bytes).digest("hex")
  let pages = 0, details = 0
  const source = createBrowserRemoteStreams(async input => {
    if (String(input).includes("events/detail")) { details++; return Response.json({ ok: true, detail: { v: 1, ref: { runId, seq: 1 }, offset: 0, nextOffset: bytes.length, totalBytes: bytes.length, complete: true, sha256: digest, encoding: "base64", chunk: bytes.toString("base64") } }) }
    pages++; visibility.set(true)
    return Response.json({ requestId: "pc-detail-page", ok: true, runId, state: { status: "finished" }, page: { v: 1, afterSeq: 0, nextAfterSeq: 1, headSeq: 1, complete: true, events: [], gap: { reason: "detail_required", ref: { runId, seq: 1 }, bytes: bytes.length } } })
  }, { visibility, waitForPoll: clock.wait })
  t.after(() => caller.abort())
  const text = (await source(observe, { signal: caller.signal })).text(); void text.catch(() => undefined)
  await until(() => visibility.listeners.size === 1); assert.equal(pages, 1); assert.equal(details, 0)
  visibility.set(false); assert.match(await text, /"seq":1/); assert.match(await text, /observe_end/)
  assert.equal(details, 1); assert.equal(clock.delays.length, 0); assert.equal(visibility.listeners.size, 0)
})
