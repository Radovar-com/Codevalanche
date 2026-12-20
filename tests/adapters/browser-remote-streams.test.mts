import assert from "node:assert/strict"
import test from "node:test"
import { createHash } from "node:crypto"
import { createBrowserRemoteStreams } from "../../lib/browser-remote/browserRemoteStreams.ts"
import { runCodevalancheAgentNextActionsStreamed, observeCodevalancheAgentRunStream } from "../../lib/agent/codevalancheAgentProtocolStreamClient.ts"

test("buffered execution is dispatched once while real paged events become canonical SSE in sequence", async () => {
  const calls: Array<{ path: string; method: string }> = []
  const events = [1, 2].map(seq => ({ v: 1, runId: "pc-run", seq, at: "2026-10-13T04:00:00Z", kind: seq === 1 ? "run.started" : "run.finished", payload: {} }))
  let completeExecute!: (response: Response) => void
  const execute = new Promise<Response>(resolve => { completeExecute = resolve })
  const jsonFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input), "https://viewer.example")
    calls.push({ path: `${url.pathname}${url.search}`, method: init?.method ?? "GET" })
    if (url.pathname.endsWith("/run")) return execute
    const after = Number(url.searchParams.get("afterSeq"))
    if (after === 0) return Response.json({ requestId: "real-page-1", ok: true, runId: "pc-run", page: { v: 1, afterSeq: 0, nextAfterSeq: 1, headSeq: 2, complete: false, events: [events[0]] } })
    const response = { requestId: "real-page-2", ok: true, runId: "pc-run", state: { status: "finished" }, page: { v: 1, afterSeq: 1, nextAfterSeq: 2, headSeq: 2, complete: true, events: [events[1]] } }
    completeExecute(Response.json(response))
    return Response.json(response)
  }
  const streams = createBrowserRemoteStreams(jsonFetch, { pollMs: 0 })
  const applied: number[] = []
  const response = await runCodevalancheAgentNextActionsStreamed("pc-run", { fetchImpl: streams, onEvent: event => applied.push(event.seq) })
  assert.deepEqual(applied, [1, 2])
  assert.equal(response.requestId, "real-page-2")
  assert.equal(calls.filter(call => call.method === "POST").length, 1)
  assert.deepEqual(calls.filter(call => call.method === "GET").map(call => new URL(call.path, "https://viewer.example").searchParams.get("afterSeq")), ["0", "1"])
})

test("observation resumes from the caller's real cursor and emits no execution POST or duplicate event", async () => {
  const calls: string[] = []
  const streams = createBrowserRemoteStreams(async input => {
    calls.push(String(input))
    return Response.json({ requestId: "page-at-cursor", ok: true, runId: "pc-run", state: { status: "finished" }, page: { v: 1, afterSeq: 17, nextAfterSeq: 18, headSeq: 18, complete: true, events: [{ v: 1, runId: "pc-run", seq: 18, at: "2026-10-13T04:00:00Z", kind: "run.finished", payload: {} }] } })
  }, { pollMs: 0 })
  const applied: number[] = []
  const result = await observeCodevalancheAgentRunStream("pc-run", { afterSeq: 17, fetchImpl: streams, onEvent: event => applied.push(event.seq) })
  assert.deepEqual(applied, [18])
  assert.equal(result.kind, "settled")
  assert.equal(calls.length, 1)
  assert.match(calls[0]!, /afterSeq=17/u)
})

test("a page gap is an explicit stream error and cannot manufacture a cursor or terminal success", async () => {
  const streams = createBrowserRemoteStreams(async () => Response.json({ requestId: "bad-page", ok: true, runId: "pc-run", state: { status: "finished" }, page: { v: 1, afterSeq: 0, nextAfterSeq: 2, headSeq: 2, complete: true, events: [{ v: 1, runId: "pc-run", seq: 2, kind: "run.finished", payload: {} }] } }), { pollMs: 0 })
  const response = await streams("/api/codevalanche-desktop/agent/runs/pc-run/events/stream?afterSeq=0")
  const text = await response.text()
  assert.match(text, /event: error/u)
  assert.doesNotMatch(text, /event: agent_event|event: final_response|settled/u)
})

test("large-event references use actual detail bytes and digest before emitting the named event", async () => {
  const event = { v: 1, runId: "pc-run", seq: 1, kind: "run.finished", payload: { text: "PC response: șț🙂" } }
  const bytes = Buffer.from(JSON.stringify(event))
  const hash = createHash("sha256").update(bytes).digest("hex")
  const calls: string[] = []
  const streams = createBrowserRemoteStreams(async input => {
    calls.push(String(input))
    if (String(input).includes("events/detail")) return Response.json({ ok: true, detail: { v: 1, ref: { runId: "pc-run", seq: 1 }, offset: 0, nextOffset: bytes.length, totalBytes: bytes.length, complete: true, sha256: hash, encoding: "base64", chunk: bytes.toString("base64") } })
    return Response.json({ requestId: "real-detail-page", ok: true, runId: "pc-run", state: { status: "finished" }, page: { v: 1, afterSeq: 0, nextAfterSeq: 1, headSeq: 1, complete: true, events: [], gap: { reason: "detail_required", ref: { runId: "pc-run", seq: 1 }, bytes: bytes.length } } })
  }, { pollMs: 0 })
  const received: unknown[] = []
  assert.equal((await observeCodevalancheAgentRunStream("pc-run", { afterSeq: 0, fetchImpl: streams, onEvent: value => received.push(value) })).kind, "settled")
  assert.deepEqual(received, [event])
  assert.match(calls[1]!, /seq=1&offset=0/u)
})

test("unknown execution delivery stops projection without redispatching the POST", async () => {
  let writes = 0
  const streams = createBrowserRemoteStreams(async (input, init) => {
    if (init?.method === "POST") { writes++; throw new Error("transport_delivery_unknown") }
    return Response.json({ requestId: "real-current-state", ok: true, runId: "pc-run", state: { status: "running" }, page: { v: 1, afterSeq: 0, nextAfterSeq: 0, headSeq: 0, complete: true, events: [] } })
  }, { pollMs: 0 })
  const response = await streams("/api/codevalanche-desktop/agent/runs/pc-run/run/stream", { method: "POST", body: '{}' })
  const text = await response.text()
  assert.match(text, /browser_remote_execution_delivery_unknown/u)
  assert.equal(writes, 1)
  assert.doesNotMatch(text, /event: final_response/u)
})

test("exact detached202 receipt keeps observing actual same-run pages and is never emitted as final", async () => {
  const calls: Array<{ method: string; path: string }> = []
  let reads = 0
  const firstPage = Promise.withResolvers<void>()
  const streams = createBrowserRemoteStreams(async (input, init) => {
    calls.push({ method: init?.method ?? "GET", path: String(input) })
    if (init?.method === "POST") return Response.json({ ok: true, accepted: true, detached: true, runId: "PC-captured" }, { status: 202 })
    await firstPage.promise
    reads++
    return reads === 1 ? Response.json({ requestId: "PC-page-running", ok: true, runId: "PC-captured", state: { status: "running" }, page: { v: 1, afterSeq: 0, nextAfterSeq: 0, headSeq: 0, complete: true, events: [] } })
      : Response.json({ requestId: "PC-final-real", ok: true, runId: "PC-captured", state: { status: "finished" }, page: { v: 1, afterSeq: 0, nextAfterSeq: 1, headSeq: 1, complete: true, events: [{ v: 1, runId: "PC-captured", seq: 1, kind: "run.finished", payload: {} }] } })
  }, { pollMs: 0 })
  const applied: number[] = []
  const completed = runCodevalancheAgentNextActionsStreamed("PC-captured", { fetchImpl: streams, onEvent: event => applied.push(event.seq) })
  firstPage.resolve()
  const response = await completed
  assert.equal(response.requestId, "PC-final-real")
  assert.deepEqual(applied, [1])
  assert.equal(calls.filter(call => call.method === "POST").length, 1)
  assert.equal(calls.filter(call => call.method === "GET").length, 2)
  assert.equal(calls.every(call => call.path.includes("PC-captured")), true)
})

test("detached202 with mismatched captured run id cannot become a terminal result or redirect observation", async () => {
  const calls: string[] = []
  const streams = createBrowserRemoteStreams(async (input, init) => {
    calls.push(String(input))
    if (init?.method === "POST") return Response.json({ ok: true, accepted: true, detached: true, runId: "other-PC-run" }, { status: 202 })
    assert.fail("a mismatched receipt must stop before requesting a page")
    return Response.json({ requestId: "PC-terminal-page", ok: true, runId: "PC-captured", state: { status: "finished" }, page: { v: 1, afterSeq: 0, nextAfterSeq: 0, headSeq: 0, complete: true, events: [] } })
  }, { pollMs: 0 })
  const response = await streams("/api/codevalanche-desktop/agent/runs/PC-captured/run/stream", { method: "POST", body: '{}' })
  const frames = await response.text()
  assert.match(frames, /event: error/u)
  assert.doesNotMatch(frames, /final_response|agent_event/u)
  assert.equal(calls.some(call => call.includes("other-PC-run")), false)
})
