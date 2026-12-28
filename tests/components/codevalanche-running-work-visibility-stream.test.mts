import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import { setImmediate } from "node:timers/promises"
import test from "node:test"

import type { CodevalancheRunningWorkItem } from "../../lib/agent/codevalancheAgentRunningWork.ts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const runningWorkPath = "/api/codevalanche-desktop/agent/running"
const livePath = "/api/codevalanche-desktop/agent/live/stream"
const notificationPath = "/__codevalanche/state-notifications/v1"
const runningWorkModule = new URL("../../app/studio/_components/useCodevalancheRunningWork.ts", import.meta.url)

async function loadRunningWork(enabled: boolean, native: boolean): Promise<typeof import("../../app/studio/_components/useCodevalancheRunningWork.ts")> {
  const entry = new URL(runningWorkModule)
  entry.searchParams.set("fixture", `${enabled}-${native}`)
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === entry.href && specifier.endsWith("/codevalancheFeatureFlagDefaults.json")) {
        return next(`data:application/json,${encodeURIComponent(JSON.stringify({ agentLiveRunningWork: enabled }))}`, context)
      }
      return next(specifier, context)
    },
  })
  try { return await import(entry.href) } finally { hook.deregister() }
}

class RendererDocument extends EventTarget {
  visibilityState = "visible"
  documentElement = {
    getAttribute(name: string) {
      return name === "data-codevalanche-node-on-demand" ? "1" : null
    },
  }

  setVisibility(state: "visible" | "hidden") {
    this.visibilityState = state
    this.dispatchEvent(new Event("visibilitychange"))
  }
}

function replaceGlobal(t: test.TestContext, name: string, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name)
  Object.defineProperty(globalThis, name, { configurable: true, value })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, name, previous)
    else Reflect.deleteProperty(globalThis, name)
  })
}

async function openSyntheticRenderer(t: test.TestContext, enabled = false, native = true) {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const document = new RendererDocument()
  const sockets: SyntheticEventSource[] = []
  class SyntheticEventSource {
    readonly path: string
    onmessage: ((event: { data: string }) => void) | null = null
    closed = false

    constructor(path: string) {
      this.path = path
      sockets.push(this)
    }

    send(type: "ready" | "heartbeat", sequence: number) {
      assert.equal(this.closed, false)
      assert.ok(this.onmessage)
      this.onmessage({ data: JSON.stringify({ type, epoch: "synthetic-renderer", sequence, sources: [] }) })
    }

    close() { this.closed = true }
  }
  replaceGlobal(t, "document", document)
  replaceGlobal(t, "window", Object.assign(new EventTarget(), { setTimeout, clearTimeout }))
  replaceGlobal(t, "EventSource", SyntheticEventSource)
  replaceGlobal(t, "codevalancheDesktop", native ? { enabled: true } : undefined)

  const requests: { method: string | undefined; validator: string | null }[] = []
  const liveReads: { path: string; method: string | undefined; closed: boolean; send(event: string, value: unknown): void; end(): void }[] = []
  let peakLiveReads = 0
  let nextCancellation: Promise<void> | undefined
  let nextLiveRefusal: 403 | 429 | undefined
  const refusedLiveReads: { path: string; status: number }[] = []
  const unexpected: string[] = []
  let userId = "synthetic-user"
  t.mock.method(globalThis, "fetch", async (path: string, options?: RequestInit) => {
    if (path === "/api/codevalanche/auth/session") {
      return Response.json({ ok: true, session: { tenantId: "synthetic-tenant", userId } })
    }
    if (path === livePath || path.startsWith(`${livePath}?`)) {
      if (nextLiveRefusal !== undefined) {
        const status = nextLiveRefusal
        nextLiveRefusal = undefined
        refusedLiveReads.push({ path, status })
        return new Response(null, { status })
      }
      const read = {
        path, method: options?.method, closed: false,
        send(event: string, value: unknown) {
          assert.ok(!read.closed && controller)
          controller.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`))
        },
        end() {
          assert.ok(!read.closed && controller)
          read.closed = true
          controller.close()
        },
      }
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined
      liveReads.push(read)
      peakLiveReads = Math.max(peakLiveReads, liveReads.filter(candidate => !candidate.closed).length)
      return new Response(new ReadableStream<Uint8Array>({
        start(value) { controller = value },
        async cancel() {
          const release = nextCancellation
          nextCancellation = undefined
          await release
          read.closed = true
        },
      }), { headers: { "content-type": "text/event-stream" } })
    }
    if (path !== runningWorkPath) {
      unexpected.push(path)
      return new Response(null, { status: 404 })
    }
    const validator = new Headers(options?.headers).get("if-none-match")
    requests.push({ method: options?.method, validator })
    const headers = { etag: '"synthetic-empty"' }
    return validator === headers.etag
      ? new Response(null, { status: 304, headers })
      : Response.json({ ok: true, runs: [], serverNowMs: 42 }, { headers })
  })

  const session = await import("../../lib/codevalanche/session/codevalancheSessionStore.ts")
  const { notificationSessionScope } = await import("../../lib/desktop/notifications/notificationStateRead.ts")
  const { getStateNotificationClient } = await import("../../lib/desktop/notifications/stateNotificationClient.ts")
  const runningWork = await loadRunningWork(enabled, native)
  const engine = await import("../../app/studio/_components/codevalancheStudioEngineState.ts")
  await session.refreshCodevalancheSession()
  assert.equal(session.getCodevalancheSessionSnapshot().authorized, true)
  t.after(() => {
    session.resetCodevalancheSessionStoreForTesting()
    engine.readStudioEngineRunningWork()
    assert.deepEqual(unexpected, [])
  })
  return {
    document, sockets, requests, liveReads, refusedLiveReads, getStateNotificationClient, runningWork, engine, notificationSessionScope,
    peakLiveReads: () => peakLiveReads,
    delayNextCancellation(release: Promise<void>) { nextCancellation = release },
    refuseNextProjection(status: 403 | 429) { nextLiveRefusal = status },
    async changeIdentity(nextUserId: string) {
      userId = nextUserId
      await session.refreshCodevalancheSession()
    },
  }
}

test("the disabled stream keeps the legacy GET on return to a healthy renderer", async t => {
  const { document, sockets, requests, liveReads, getStateNotificationClient, runningWork } = await openSyntheticRenderer(t)
  const { subscribeCodevalancheRunningWork, readCurrentRunningWorkSnapshot } = runningWork
  const release = subscribeCodevalancheRunningWork(() => {})
  try {
    await setImmediate()
    assert.deepEqual(requests, [{ method: "GET", validator: null }], "one initial GET")
    assert.deepEqual(sockets.map(socket => socket.path), [notificationPath])
    assert.equal(readCurrentRunningWorkSnapshot().loaded, true)
    const socket = sockets[0]!
    socket.send("ready", 0)
    await setImmediate()
    assert.equal(getStateNotificationClient().healthy("running"), true)
    assert.deepEqual(requests[1], { method: "GET", validator: '"synthetic-empty"' }, "one Ready synchronization GET")
    const afterReady = requests.length

    document.setVisibility("hidden")
    socket.send("heartbeat", 1)
    await setImmediate()
    assert.equal(requests.length, afterReady, "zero hidden GETs")

    document.setVisibility("visible")
    await setImmediate()
    assert.equal(getStateNotificationClient().healthy("running"), true)
    assert.equal(sockets.length, 1, "the notification stream was never reopened")
    assert.deepEqual(requests.slice(afterReady), [{ method: "GET", validator: '"synthetic-empty"' }], "one legacy GET on return")
    assert.deepEqual(liveReads, [], "the disabled stream was never opened")
  } finally {
    release()
  }
})

function runningRow(runId: string): CodevalancheRunningWorkItem {
  return {
    runId, origin: "conversation", automationId: null, status: "running", summary: "Synthetic run",
    workspaceId: "synthetic-workspace", workspaceRoot: null, workspaceRootRef: null,
    conversationId: `conversation-${runId}`, engineLabel: null, startedAt: null, elapsedMs: null,
    lastEventAgeMs: null, liveness: "live", rescuedByWorkerLease: false, needsAttention: null,
    attentionId: null, currentActivity: null, currentStepTitle: null, activeChildCount: 0,
    childCount: 0, cancelRequested: false, lastTs: "", lastSeq: 1,
  }
}

test("a renderer without the desktop bridge keeps the existing read when the stream flag is on", async t => {
  const { requests, liveReads, runningWork } = await openSyntheticRenderer(t, true, false)
  const release = runningWork.subscribeCodevalancheRunningWork(() => {})
  try {
    await setImmediate()
    assert.deepEqual(requests, [{ method: "GET", validator: null }])
    assert.deepEqual(liveReads, [])
  } finally {
    release()
  }
})

test("the enabled stream is shared and a healthy window return never fetches running work", async t => {
  const { document, sockets, requests, liveReads, runningWork, peakLiveReads, changeIdentity, delayNextCancellation } =
    await openSyntheticRenderer(t, true)
  const row = runningRow("live")
  const main: number[] = []
  const side: number[] = []
  const subscribe = runningWork.subscribeCodevalancheRunningWork
  const releaseMain = subscribe(snapshot => main.push(snapshot.items.length), 5_000)
  const releaseSide = subscribe(snapshot => side.push(snapshot.items.length), 15_000)
  const snapshot = (epoch: string, seq: number, rows: CodevalancheRunningWorkItem[]) => ({
    kind: "snapshot", epoch, seq, rows, serverNowMs: 42,
  })
  try {
    await setImmediate()
    assert.deepEqual(liveReads.map(read => [read.path, read.method]), [[livePath, "GET"]], "one initial SSE for both consumers")
    assert.deepEqual(requests, [], "zero initial legacy GETs")
    assert.deepEqual(sockets, [], "RunningWork did not open the legacy invalidation stream")
    liveReads[0]!.send("snapshot", snapshot("first", 0, [row]))
    await setImmediate()
    assert.deepEqual(main, [0, 1])
    assert.deepEqual(side, [0, 1])

    document.setVisibility("hidden")
    liveReads[0]!.send("snapshot", snapshot("first", 1, []))
    liveReads[0]!.send("heartbeat", { kind: "heartbeat" })
    await setImmediate()
    assert.deepEqual(main, [0, 1, 0])
    assert.deepEqual(side, [0, 1, 0])
    t.mock.timers.tick(20_000)
    assert.deepEqual(requests, [], "zero hidden reads despite the legacy polling interval")

    document.setVisibility("visible")
    await setImmediate()
    assert.equal(liveReads.length, 1, "return did not reopen the stream")
    assert.deepEqual(requests, [], "zero legacy GETs on return")

    const cancellation = Promise.withResolvers<void>()
    delayNextCancellation(cancellation.promise)
    const refreshed = runningWork.refreshCodevalancheRunningWork()
    try {
      assert.strictEqual(refreshed, runningWork.refreshCodevalancheRunningWork(), "simultaneous explicit refresh shares one replacement stream")
      await setImmediate()
      assert.equal(liveReads.length, 1, "replacement waits for the old reader's cancellation to finish")
    } finally { cancellation.resolve() }
    await setImmediate()
    assert.equal(liveReads[0]!.closed, true)
    assert.deepEqual(liveReads.map(read => read.path), [livePath, `${livePath}?afterEpoch=first&afterSeq=1`])
    liveReads[1]!.send("snapshot", snapshot("second", 0, [row]))
    await refreshed
    assert.deepEqual(runningWork.readCurrentRunningWorkSnapshot().items, [row])

    await changeIdentity("synthetic-next-user")
    await setImmediate()
    assert.equal(liveReads[1]!.closed, true)
    assert.equal(liveReads[2]!.path, livePath, "the new session does not send the old session's cursor")
    assert.deepEqual(runningWork.readCurrentRunningWorkSnapshot().items, [])
    assert.equal(peakLiveReads(), 1)
    assert.deepEqual(requests, [])
  } finally {
    releaseMain()
    releaseSide()
    await setImmediate()
  }
  assert.ok(liveReads.every(read => read.closed), "the last consumer closed the stream")
})

test("the live stream reattaches after an invalid frame and retires an explicitly denied scope", async t => {
  const { requests, liveReads, refusedLiveReads, runningWork, refuseNextProjection } = await openSyntheticRenderer(t, true)
  const release = runningWork.subscribeCodevalancheRunningWork(() => {})
  const read = runningWork.readCurrentRunningWorkSnapshot
  const row = runningRow("live")
  const snapshot = { kind: "snapshot", epoch: "first", seq: 5, rows: [row], serverNowMs: 42 }
  try {
    await setImmediate()
    liveReads[0]!.send("snapshot", snapshot)
    await setImmediate()
    assert.deepEqual(read().items, [row])
    liveReads[0]!.send("snapshot", { ...snapshot, seq: 6, rows: [{ runId: "incomplete" }] })
    await setImmediate()
    assert.equal(liveReads[0]!.closed, true)
    assert.deepEqual(read().items, [row])
    refuseNextProjection(403)
    t.mock.timers.tick(4_999)
    await setImmediate()
    assert.deepEqual(refusedLiveReads, [], "the replacement after an invalid frame waits five seconds")
    t.mock.timers.tick(1)
    await setImmediate()
    assert.deepEqual(refusedLiveReads, [{ path: livePath, status: 403 }], "an invalid frame requests a new complete image without a cursor")
    assert.deepEqual(read().items, [], "the refused scope no longer supplies rows")
    assert.equal(read().error, "http_403")
    t.mock.timers.tick(20_000)
    await setImmediate()
    assert.equal(liveReads.length, 1, "the renderer did not retry an authorization refusal")
    assert.deepEqual(requests, [], "recovery and refusal never select the legacy GET")
  } finally { release() }
})

test("automatic EOF and rate-limit retries wait five seconds but an explicit refresh wakes the retry", async t => {
  const { requests, liveReads, refusedLiveReads, runningWork, refuseNextProjection, peakLiveReads } = await openSyntheticRenderer(t, true)
  const release = runningWork.subscribeCodevalancheRunningWork(() => {})
  const cursorPath = `${livePath}?afterEpoch=initial&afterSeq=5`
  const row = runningRow("live")
  try {
    await setImmediate()
    assert.deepEqual(liveReads.map(read => read.path), [livePath], "the initial connection is immediate")
    liveReads[0]!.send("snapshot", { kind: "snapshot", epoch: "initial", seq: 5, rows: [row], serverNowMs: 42 })
    await setImmediate()
    t.mock.timers.tick(20_000)
    await setImmediate()
    assert.equal(liveReads.length, 1, "a healthy stream is not reopened on a timer")

    liveReads[0]!.end()
    await setImmediate()
    refuseNextProjection(429)
    t.mock.timers.tick(4_999)
    await setImmediate()
    assert.deepEqual(refusedLiveReads, [], "EOF cannot reconnect before five seconds")
    t.mock.timers.tick(1)
    await setImmediate()
    assert.deepEqual(refusedLiveReads, [{ path: cursorPath, status: 429 }])

    t.mock.timers.tick(4_999)
    await setImmediate()
    assert.equal(liveReads.length, 1, "a 429 cannot reconnect before five seconds")
    t.mock.timers.tick(1)
    await setImmediate()
    assert.deepEqual(liveReads.map(read => read.path), [livePath, cursorPath])

    liveReads[1]!.end()
    await setImmediate()
    const refreshed = runningWork.refreshCodevalancheRunningWork()
    await setImmediate()
    assert.deepEqual(liveReads.map(read => read.path), [livePath, cursorPath, cursorPath], "explicit refresh reconnects without advancing the clock")
    liveReads[2]!.send("snapshot", { kind: "snapshot", epoch: "replacement", seq: 0, rows: [], serverNowMs: 42 })
    await refreshed
    t.mock.timers.tick(5_000)
    await setImmediate()
    assert.equal(liveReads.length, 3, "the cancelled delay cannot open another stream")
    assert.equal(peakLiveReads(), 1)
    assert.deepEqual(requests, [], "neither reconnect nor explicit refresh calls the legacy route")
  } finally { release() }
  await setImmediate()
  assert.ok(liveReads.every(read => read.closed))
})

test("authorized frames replace and update the one running-work snapshot even when hidden", async t => {
  const { document, requests, engine, runningWork, notificationSessionScope } = await openSyntheticRenderer(t)
  const scope = notificationSessionScope()
  assert.ok(scope)
  const stream = engine.attachStudioEngineRunningWorkObservation(scope)
  assert.ok(stream)
  const read = runningWork.readCurrentRunningWorkSnapshot
  const first = runningRow("first")
  const second = runningRow("second")
  const third = runningRow("third")
  const hint = { tenantId: "synthetic-tenant", userId: "synthetic-user", revision: "synthetic-revision" }

  assert.equal(stream.apply({ kind: "snapshot", epoch: "e1", seq: 4, rows: [first, second], serverNowMs: 42, coordinatorSummaryHint: hint }, 55), "applied")
  assert.strictEqual(read(), engine.readStudioEngineRunningWork())
  assert.deepEqual(read().items, [first, second])
  assert.deepEqual(read().clock, { serverNowMs: 42, fetchedAtClientMs: 55 })
  assert.deepEqual(read().coordinatorSummaryHint, hint)

  document.setVisibility("hidden")
  const changed = { ...second, needsAttention: "approval" as const, attentionId: "synthetic-approval" }
  const delta = { kind: "delta" as const, epoch: "e1", seq: 5, changed: [changed, third], deleted: [first.runId], runOrder: [third.runId, second.runId] }
  assert.equal(stream.apply(delta, 56), "applied")
  const projected = read()
  assert.deepEqual(projected.items, [third, changed])
  assert.deepEqual(projected.clock, { serverNowMs: 42, fetchedAtClientMs: 55 })
  assert.deepEqual(projected.coordinatorSummaryHint, hint)
  assert.equal(stream.apply(delta, 57), "ignored", "duplicate does not publish")
  assert.equal(stream.apply({ ...delta, epoch: "unrelated", seq: 6 }, 57), "ignored", "another epoch in this attachment does not publish")
  assert.strictEqual(read(), projected)

  document.setVisibility("visible")
  assert.deepEqual(requests, [], "applying authorized frames is transport independent")
  stream.close()
})

test("gaps, invalid ordering and obsolete attachments leave the last confirmed rows intact", async t => {
  const { engine, runningWork, notificationSessionScope, changeIdentity } = await openSyntheticRenderer(t)
  const scope = notificationSessionScope()
  assert.ok(scope)
  const first = engine.attachStudioEngineRunningWorkObservation(scope)
  assert.ok(first)
  const read = runningWork.readCurrentRunningWorkSnapshot
  const row = runningRow("first")
  const snapshot = { kind: "snapshot" as const, epoch: "old", seq: 2, rows: [row], serverNowMs: 42 }
  const delta = { kind: "delta" as const, epoch: "old", seq: 3, changed: [], deleted: [] }
  assert.equal(first.apply(delta, 55), "needs-snapshot", "a delta cannot initialize an attachment")
  assert.equal(first.apply(snapshot, 55), "applied")
  const confirmed = read()
  assert.equal(first.apply({ ...delta, runOrder: ["not-present"] }, 56), "needs-snapshot")
  assert.strictEqual(read(), confirmed)
  assert.equal(first.apply(delta, 57), "needs-snapshot", "a paused attachment requires a replacement image")
  assert.equal(first.apply({ ...snapshot, seq: 4 }, 58), "applied")
  assert.equal(first.apply({ ...delta, seq: 6 }, 59), "needs-snapshot", "a gap does not apply its delta")
  assert.deepEqual(read().items, [row])

  const next = engine.attachStudioEngineRunningWorkObservation(scope)
  assert.ok(next)
  const replacement = { ...snapshot, epoch: "fresh", seq: 0, rows: [] }
  assert.equal(next.apply(replacement, 59), "applied", "a new attachment can replace using sequence zero")
  assert.equal(first.apply({ ...snapshot, seq: 100 }, 59), "ignored")
  first.close()
  assert.equal(next.apply({ ...delta, epoch: "fresh", seq: 1, changed: [row] }, 60), "applied")
  await changeIdentity("synthetic-next-user")
  assert.equal(next.apply({ ...replacement, seq: 2 }, 60), "ignored", "an old identity cannot publish")
  assert.equal(engine.attachStudioEngineRunningWorkObservation(scope), null)
  assert.equal(read().loaded, false)
  assert.deepEqual(read().items, [])
})

test("a broken poll retains the last valid rows, clears its validator and never confirms absence", async t => {
  const { runningWork } = await openSyntheticRenderer(t)
  const { refreshCodevalancheRunningWork: refresh, readCurrentRunningWorkSnapshot: snapshot } = runningWork
  const headers = { etag: '"present"' }
  const responses = [
    Response.json({ ok: true, runs: [runningRow("r")] }, { headers }),
    new Response(null, { status: 304, headers }),
    Response.json({ ok: true }, { headers }),
    new Response(null, { status: 304, headers }),
    Response.json({ ok: true, runs: [runningRow("r"), {}] }),
    Response.json({ ok: true, runs: [runningRow("new"), null] }, { headers }),
    Response.json({ ok: true, runs: [] }),
  ]
  const validators: (string | null)[] = []
  t.mock.method(globalThis, "fetch", async (path: string, options?: RequestInit) => {
    assert.equal(path, runningWorkPath)
    assert.equal(options?.method, "GET")
    validators.push(new Headers(options?.headers).get("if-none-match"))
    return responses.shift()!
  })
  const answers: string[][] = []
  const release = runningWork.subscribeCodevalancheRunningWorkAnswers(items => answers.push(items.map(row => row.runId)))
  try {
    await refresh()
    const previous = snapshot().items
    assert.deepEqual(previous.map(row => row.runId), ["r"])
    await refresh()
    assert.equal(snapshot().error, null)
    for (let i = 0; i < 3; i++) {
      await refresh()
      assert.equal(snapshot().items, previous)
      assert.ok(snapshot().error)
      assert.deepEqual(answers, [["r"], ["r"]])
    }
    await refresh()
    assert.deepEqual(snapshot().items.map(row => row.runId).sort(), ["new", "r"])
    assert.ok(snapshot().error)
    assert.deepEqual(answers, [["r"], ["r"]])
    await refresh()
    assert.deepEqual(answers, [["r"], ["r"], []])
    assert.equal(snapshot().error, null)
    assert.deepEqual(validators, [null, headers.etag, headers.etag, null, null, null, null])
  } finally {
    release()
  }
})

test("running work reattaches without the old cursor when a new native epoch arrives on one stream", async t => {
  const { runningWork, liveReads, requests, peakLiveReads, notificationSessionScope } = await openSyntheticRenderer(t, true)
  const release = runningWork.subscribeCodevalancheRunningWork(() => {})
  const read = runningWork.readCurrentRunningWorkSnapshot
  const first = runningRow("first")
  const second = runningRow("second")
  const image = { kind: "snapshot", epoch: "old", seq: 5, serverNowMs: 42, rows: [first] }
  const restart = { ...image, epoch: "new", seq: 0, rows: [second] }
  try {
    await setImmediate()
    liveReads[0]!.send("snapshot", image)
    await setImmediate()
    assert.deepEqual(read().items, [first])
    assert.equal(runningWork.hasCodevalancheRunningWorkStreamSnapshot(notificationSessionScope()!), true)
    // The Rust encoder restarts with a snapshot on a generation change.
    liveReads[0]!.send("snapshot", restart)
    await setImmediate()
    assert.equal(liveReads[0]!.closed, true)
    assert.equal(runningWork.hasCodevalancheRunningWorkStreamSnapshot(notificationSessionScope()!), false)
    assert.deepEqual(read().items, [first], "preserve the last coherent image until reconfirmed")
    t.mock.timers.tick(5_000)
    await setImmediate()
    assert.deepEqual(liveReads.map(read => read.path), [livePath, livePath])
    liveReads[1]!.send("snapshot", restart)
    liveReads[1]!.send("delta", { kind: "delta", epoch: "new", seq: 1, changed: [first], deleted: [], runOrder: ["first", "second"] })
    await setImmediate()
    assert.deepEqual(read().items, [first, second])
    assert.deepEqual(read().cursor, { epoch: "new", seq: 1 })
    assert.equal(peakLiveReads(), 1)
    assert.deepEqual(requests, [])
  } finally { release(); await setImmediate() }
  assert.equal(liveReads.at(-1)?.closed, true)
})

test("running work never treats a mixed or refused image as confirmation that a run disappeared", async t => {
  const { runningWork, liveReads } = await openSyntheticRenderer(t, true)
  const release = runningWork.subscribeCodevalancheRunningWork(() => {})
  const current = runningWork.readCurrentRunningWorkSnapshot
  const image = { kind: "snapshot", epoch: "boot", seq: 2, rows: [runningRow("active")], serverNowMs: 42 }
  try {
    for (const extra of [{ changed: [], deleted: [] }, { ok: false }, { error: "not_available" }]) {
      await setImmediate()
      const stream = liveReads.at(-1)!
      stream.send("snapshot", image)
      await setImmediate()
      assert.deepEqual(current().items, image.rows)
      stream.send("snapshot", { ...image, ...extra, seq: 3, rows: [] })
      await setImmediate()
      assert.deepEqual(current().items, image.rows)
      assert.deepEqual(current().cursor, { epoch: image.epoch, seq: image.seq })
      assert.equal(stream.closed, true)
      t.mock.timers.tick(5_000)
    }
  } finally { release(); await setImmediate() }
})
