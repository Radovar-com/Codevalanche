import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate as nextTurn } from "node:timers/promises"
import { observeCodevalancheAgentRunStream, observeCodevalancheAgentRunningWorkStream } from "../lib/agent/codevalancheAgentProtocolStreamClient.ts"
import { observeAgentChatWatchedRun, readAgentChatWatchedRun } from "../app/studio/_components/containers/agentChatWatchedRunWiring.ts"
import { agentMessageRoutes } from "../lib/generated/contracts/agent-message/index.ts"
import { createCodevalancheAgentStudioRunEventLedger } from "../lib/agent/codevalancheAgentStudioRunLedger.ts"
import { buildCodevalancheAgentRunEventsPage } from "../lib/agent/codevalancheAgentRunEventsPage.ts"
import type { CodevalancheAgentEvent } from "../lib/agent/codevalancheAgentPlatformKernel.ts"
import { createEmptyCodevalancheChatKernelState as createEmptyCodevalancheAgentRunState } from "../lib/agent/codevalancheAgentRunStateHelpers.ts"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS } from "../lib/client-runtime/codevalancheRouteRequest.ts"

const runId = "run_observer_reader_cleanup"
const event: CodevalancheAgentEvent = { v: 1, runId, seq: 1, ts: "2026-10-24T08:00:00.000Z", kind: "run.started", payloadV: 1, payload: {} }
const frame = (name: string, value: unknown) => `event: ${name}\ndata: ${JSON.stringify(value)}\n\n`
const toolOutput = (runId: string, seq: number): CodevalancheAgentEvent => ({
  ...event, runId, seq, kind: "tool.stdout",
  payload: { toolCallId: "fixture-tool", capabilityId: "external_agent.run", providerId: "external-agent", chunk: "Fixture output" },
})

for (const strict of [true, false]) {
  for (const [status, abort] of [[401, false], [403, false], [503, false], [200, true], [503, true]] as const) {
    test(`${strict ? "shared" : "watched"} stream releases unread HTTP ${status} on ${abort ? "abort" : "refusal"} without waiting for cancel`, async t => {
      const caller = new AbortController()
      const pending = Promise.withResolvers<void>()
      t.after(() => pending.resolve())
      const body = new ReadableStream<Uint8Array>()
      const getReader = t.mock.method(body, "getReader")
      const cancel = t.mock.method(body, "cancel", () => pending.promise)
      const fetchImpl = async () => {
        if (abort) caller.abort()
        return { ok: status === 200, status, body }
      }
      const signal = caller.signal
      const watching = strict
        ? observeCodevalancheAgentRunningWorkStream({ signal, fetchImpl, onFrame: () => assert.fail() })
        : observeCodevalancheAgentRunStream(runId, { afterSeq: 0, signal, fetchImpl, onEvent: () => assert.fail() })
      const result = await Promise.race([watching, nextTurn("blocked on cancellation")])
      assert.deepEqual(result, abort ? { kind: "aborted" } : { kind: "unavailable", status })
      assert.equal(getReader.mock.callCount(), 0)
      assert.equal(cancel.mock.callCount(), 1)
    })
  }
}

test("a watched-run event callback failure cancels the HTTP body and releases its reader", async () => {
  let cancellations = 0
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(frame("agent_event", event))) },
    cancel() { cancellations++ },
  })
  try {
    const outcome = await observeCodevalancheAgentRunStream(runId, {
      afterSeq: 0, fetchImpl: async () => ({ ok: true, body }),
      onEvent() { throw new Error("synthetic projection consumer failure") },
    })
    assert.deepEqual(outcome, { kind: "closed" })
    assert.equal(cancellations, 1, "the client must release the response when its consumer cannot apply a frame")
    assert.equal(body.locked, false, "the completed client must release its reader lock")
  } finally {
    // The baseline keeps the reader locked. No timer/network is used by this fixture.
    if (!body.locked) await body.cancel().catch(() => {})
  }
})

test("a normal watched-run end still delivers one event, cancels once and unlocks the body", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let cancellations = 0
  let transportSignal: AbortSignal | undefined
  const received: number[] = []
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(frame("agent_event", event) + frame("observe_end", { runId, reason: "settled", lastObservedSeq: event.seq }))) },
    cancel() { cancellations++ },
  })
  const outcome = await observeCodevalancheAgentRunStream(runId, {
    afterSeq: 0, fetchImpl: async (_url, init) => {
      transportSignal = init?.signal
      return { ok: true, body }
    }, onEvent: item => received.push(item.seq),
  })
  assert.deepEqual(outcome, { kind: "settled" })
  assert.deepEqual(received, [1])
  assert.equal(cancellations, 1)
  assert.equal(body.locked, false)
  t.mock.timers.tick(40_000)
  assert.equal(transportSignal?.aborted, false, "the closed observation leaves no deadline armed")
})

test("a watched run with no HTTP response stops trying to attach after forty seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let transportSignal: AbortSignal | undefined
  const watching = observeCodevalancheAgentRunStream(runId, {
    afterSeq: 0,
    fetchImpl: (_url, init) => {
      transportSignal = init?.signal
      return new Promise((_resolve, reject) => {
        transportSignal?.addEventListener("abort", () => reject(transportSignal?.reason), { once: true })
      })
    },
    onEvent() { assert.fail("a successful attachment did not arrive") },
  })
  t.mock.timers.tick(39_999)
  assert.equal(transportSignal?.aborted, false)
  t.mock.timers.tick(1)
  assert.deepEqual(await watching, { kind: "unavailable", status: null })
  assert.equal(transportSignal?.reason.name, "TimeoutError")
})

test("the default watched stream outlives a finite read with heartbeats and closes when silent", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let writer!: ReadableStreamDefaultController<Uint8Array>
  let cancellations = 0
  let transportSignal: AbortSignal | undefined
  const heartbeats: number[] = []
  const body = new ReadableStream<Uint8Array>({
    start(controller) { writer = controller },
    cancel() { cancellations++ },
  })
  const fetchCalls = t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    assert.equal(url, `${agentMessageRoutes["runs.observe"].path(runId)}?afterSeq=0`)
    assert.equal(init?.method, "GET")
    assert.equal(init?.cache, "no-store")
    transportSignal = init?.signal ?? undefined
    return new Response(body)
  })
  const watching = observeCodevalancheAgentRunStream(runId, {
    afterSeq: 0,
    onEvent() {},
    onHeartbeat(heartbeat) { heartbeats.push(heartbeat.headSeq) },
  })
  await nextTurn()
  for (const headSeq of [1, 2]) {
    t.mock.timers.tick(30_000)
    writer.enqueue(new TextEncoder().encode(frame("heartbeat", {
      runId, ts: event.ts, startedAt: event.ts, elapsedMs: headSeq * 30_000, headSeq,
    })))
    await nextTurn()
  }
  assert.deepEqual(heartbeats, [1, 2], "an active observation can outlive the first deadline")
  assert.equal(transportSignal?.aborted, false)
  t.mock.timers.tick(39_999)
  writer.enqueue(new Uint8Array())
  await nextTurn()
  assert.equal(transportSignal?.aborted, false)
  t.mock.timers.tick(1)
  assert.deepEqual(await watching, { kind: "closed" })
  assert.equal(transportSignal?.reason.name, "TimeoutError")
  assert.equal(fetchCalls.mock.callCount(), 1)
  assert.equal(cancellations, 1)
  assert.equal(body.locked, false)
})

test("the default watched stream forwards the composed signal and aborts when its caller leaves", async t => {
  const caller = new AbortController()
  t.after(() => caller.abort())
  const body = new ReadableStream<Uint8Array>()
  const compose = t.mock.method(AbortSignal, "any")
  let transportSignal: AbortSignal | null | undefined
  t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    transportSignal = init?.signal
    return new Response(body)
  })
  const watching = observeCodevalancheAgentRunStream(runId, {
    afterSeq: 0, signal: caller.signal,
    onEvent() { assert.fail("this body did not send any events") },
  })
  await nextTurn()
  assert.equal(body.locked, true)
  assert.ok(transportSignal)
  assert.equal(transportSignal, compose.mock.calls[0]?.result)
  assert.equal(compose.mock.callCount(), 1)
  const reason = new Error("The caller left the fixture run")
  caller.abort(reason)
  assert.deepEqual(await watching, { kind: "aborted" })
  assert.equal(transportSignal.reason, reason)
  assert.equal(body.locked, false)
})

test("switching watched conversations inside a callback discards the rest of the old SSE block", async t => {
  const leftRun = "visit-a", rightRun = "visit-b"
  const leftUrl = `${agentMessageRoutes["runs.observe"].path(leftRun)}?afterSeq=4`
  const rightUrl = `${agentMessageRoutes["runs.observe"].path(rightRun)}?afterSeq=8`
  const left = new AbortController()
  const right = new AbortController()
  const calls: string[] = []
  const applied: string[] = []
  let visible = leftRun
  let leftBodyCancellations = 0
  t.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) => {
    calls.push(url)
    assert.equal(init?.method, "GET")
    assert.ok(init?.signal)
    assert.ok(url === leftUrl || url === rightUrl)
    const observed = url === leftUrl ? leftRun : rightRun
    const seqs = observed === leftRun ? [5, 6] : [9]
    return Promise.resolve(new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        const frames = seqs.map(seq => frame("agent_event", toolOutput(observed, seq)))
        frames.push(frame("observe_end", { runId: observed, reason: "settled", lastObservedSeq: seqs.at(-1) }))
        controller.enqueue(new TextEncoder().encode(frames.join("")))
      },
      cancel() { if (observed === leftRun) leftBodyCancellations++ },
    })))
  })

  const old = await observeAgentChatWatchedRun(leftRun)(4, item => {
    applied.push(`${visible}:${item.runId}:${item.seq}`)
    if (item.seq === 5) {
      visible = rightRun
      left.abort()
    }
  }, left.signal)
  const current = await observeAgentChatWatchedRun(rightRun)(8, item => {
    applied.push(`${visible}:${item.runId}:${item.seq}`)
  }, right.signal)

  assert.deepEqual(applied, [`${leftRun}:${leftRun}:5`, `${rightRun}:${rightRun}:9`])
  assert.deepEqual(old, { kind: "aborted" })
  assert.deepEqual(current, { kind: "settled" })
  assert.equal(leftBodyCancellations, 1)
  assert.deepEqual(calls, [leftUrl, rightUrl])
})

test("the old watched page cannot append after a visit change while the new visit keeps its own cursor", async t => {
  const old = new AbortController()
  const current = new AbortController()
  const later = Promise.withResolvers<Response>()
  const calls: Array<{ url: URL; signal?: AbortSignal | null }> = []
  const published: string[] = []
  const oldId = "page-a", currentId = "page-b"
  const oldLedger = createCodevalancheAgentStudioRunEventLedger(oldId)
  const currentLedger = createCodevalancheAgentStudioRunEventLedger(currentId)
  const started = (runId: string): CodevalancheAgentEvent => ({ ...event, runId })
  oldLedger.events.push(started(oldId))
  currentLedger.events.push(started(currentId))
  const page = (runId: string) => {
    const events = [started(runId), toolOutput(runId, 2)]
    const result = buildCodevalancheAgentRunEventsPage({ runId, events, afterSeq: 1, pageSize: 128 })
    assert.ok(result.ok)
    const state = { ...createEmptyCodevalancheAgentRunState(), runId, status: "running" }
    return Response.json({ ok: true, runId, state, page: result.page })
  }
  t.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) => {
    const parsed = new URL(url, "http://fixture")
    calls.push({ url: parsed, signal: init?.signal })
    assert.equal(init?.method, "GET")
    if (parsed.pathname === agentMessageRoutes["runs.events"].path(oldId)) return later.promise
    assert.equal(parsed.pathname, agentMessageRoutes["runs.events"].path(currentId))
    return Promise.resolve(page(currentId))
  })
  const collect = (events: readonly CodevalancheAgentEvent[]) => {
    published.push(...events.map(item => `${item.runId}:${item.seq}`))
  }

  const oldRead = readAgentChatWatchedRun({ ledger: oldLedger, signal: old.signal, onNewEvents: collect })
  await nextTurn()
  assert.equal(calls[0]?.signal?.aborted, false)
  old.abort()
  const next = await readAgentChatWatchedRun({ ledger: currentLedger, signal: current.signal, onNewEvents: collect })
  later.resolve(page(oldId))

  assert.equal((await oldRead).restoreState, "superseded")
  assert.equal(next.projection.runId, currentId)
  assert.equal(next.restoreState, "attached")
  assert.equal(calls[0]?.signal?.aborted, true)
  assert.deepEqual(oldLedger.events.map(item => item.seq), [1])
  assert.deepEqual(currentLedger.events.map(item => item.seq), [1, 2])
  assert.deepEqual(published, [`${currentId}:2`])
  assert.deepEqual(calls.map(({ url }) => [url.pathname, url.searchParams.get("afterSeq"), url.searchParams.get("pageVersion")]), [
    [agentMessageRoutes["runs.events"].path(oldId), "1", "1"],
    [agentMessageRoutes["runs.events"].path(currentId), "1", "1"],
  ])
})

test("the default watched page read retires an unanswered transport at the local read deadline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const ledger = createCodevalancheAgentStudioRunEventLedger("unanswered-page")
  const signals: AbortSignal[] = []
  t.mock.method(globalThis, "fetch", (_url: string, init?: RequestInit) => {
    const signal = init?.signal
    assert.ok(signal)
    signals.push(signal)
    return new Promise<Response>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    })
  })
  const pending = readAgentChatWatchedRun({ ledger, onNewEvents: () => assert.fail("no page was returned") })
  t.mock.timers.tick(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS - 1)
  assert.equal(signals[0]?.aborted, false)
  t.mock.timers.tick(1)
  assert.equal((await pending).restoreState, "reconnecting")
  assert.equal(signals[0]?.reason?.code, "native_request_timeout")
  assert.equal(signals.length, 1)
  assert.deepEqual(ledger.events, [])
})

// B (1.1.85.3, Linux): the shell follows a burst of frames on an event stream with an SSE
// comment (WebKitGTK hands over a chunk's rest only when more bytes arrive). Readers ignore it.
test("the running-work stream ignores the shell's comment after a burst", async () => {
  const caller = new AbortController()
  const snapshot = { kind: "snapshot", epoch: "e1", seq: 1, serverNowMs: 1, rows: [] }
  const delta = { kind: "delta", epoch: "e1", seq: 2, changed: [], deleted: ["run_a"] }
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of [frame("snapshot", snapshot), ":\n\n", frame("delta", delta), ":\n\n"]) controller.enqueue(new TextEncoder().encode(part))
      controller.close()
    },
  })
  const seen: number[] = []
  const outcome = await observeCodevalancheAgentRunningWorkStream({
    signal: caller.signal, fetchImpl: async () => new Response(body), onFrame: received => { seen.push(received.seq); return "accepted" },
  })
  assert.deepEqual(seen, [1, 2])
  assert.notEqual((outcome as { kind?: string }).kind, "lagged")
})