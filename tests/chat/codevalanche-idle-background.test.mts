import assert from "node:assert/strict"
import test from "node:test"
import { startAgentChatWorkspaceRevisionPolling } from "../../app/studio/_components/containers/useAgentChatWorkspaceRevisionPolling.ts"
import { createCodevalancheSubscriptionUsageStore } from "../../app/studio/_components/codevalancheSubscriptionUsageStore.ts"
import { refreshCodevalancheSession, subscribeToCodevalancheSession } from "../../lib/codevalanche/session/codevalancheSessionStore.ts"

const settle = () => new Promise<void>(resolve => setImmediate(resolve))
const demand = (init?: RequestInit) => new Headers(init?.headers).get("x-codevalanche-demand")
const deferred = (seconds: number) => Response.json({
  ok: false, error: "native_route_unavailable", reason: "background_deferred",
}, { status: 503, headers: { "retry-after": String(seconds), "x-codevalanche-demand": "background" } })

/** A single outstanding timeout. Advance it without waiting on the wall clock. */
function clock() {
  let now = 0
  let pending: { callback: () => void; ms: number } | null = null
  return {
    now: () => now,
    schedule(callback: () => void, ms: number) {
      assert.equal(pending, null)
      const task = { callback, ms }
      pending = task
      return () => { if (pending === task) pending = null }
    },
    delay: () => pending?.ms,
    async fire() {
      const current = pending
      assert.ok(current)
      pending = null
      now += current.ms
      current.callback()
      await settle()
    },
  }
}

test("draft timer waits for the native retry, preserving the last revision and explicit focus", async t => {
  const timer = clock()
  const target = new EventTarget()
  const requests: (string | null)[] = []
  const revisions: string[] = []
  const stop = startAgentChatWorkspaceRevisionPolling({
    workspaceId: "workspace", baselineRevision: "first", target,
    scheduleFallback: timer.schedule,
    onResponse: (_, reply) => revisions.push(reply.workspaceRevision),
    fetchImpl: async (_, init) => {
      requests.push(demand(init))
      if (requests.length === 2 || requests.length === 4) return deferred(283)
      return Response.json({
        ok: true, workspaceRevision: "first", workspaceUpdatedAt: "2026-01-01",
        coordination: { status: "current", action: "continue", expectedRevision: "first", currentRevision: "first", reason: "revision_match" },
      })
    },
  })
  t.after(stop)
  await settle()
  assert.equal(timer.delay(), 20_000)
  await timer.fire()
  assert.deepEqual(requests, [null, "background"])
  assert.deepEqual(revisions, ["first"])
  assert.equal(timer.delay(), 283_000)
  await timer.fire()
  assert.deepEqual(revisions, ["first", "first"])
  assert.equal(timer.delay(), 20_000)
  await timer.fire()
  target.dispatchEvent(new Event("focus"))
  await settle()
  assert.deepEqual(requests, [null, "background", "background", "background", null])
  assert.equal(timer.delay(), 20_000)
  stop()
  assert.equal(timer.delay(), undefined)
})

test("a draft focus that overlaps a deferred passive read is served immediately", async t => {
  const timer = clock()
  const target = new EventTarget()
  const requests: (string | null)[] = []
  let release!: () => void
  const stop = startAgentChatWorkspaceRevisionPolling({
    workspaceId: "workspace", baselineRevision: "first", target,
    scheduleFallback: timer.schedule, onResponse: () => {},
    fetchImpl: async (_, init) => {
      requests.push(demand(init))
      if (requests.length === 2) {
        await new Promise<void>(resolve => { release = resolve })
        return deferred(270)
      }
      return Response.json({})
    },
  })
  t.after(stop)
  await settle()
  await timer.fire()
  target.dispatchEvent(new Event("focus"))
  target.dispatchEvent(new Event("focus"))
  release()
  await settle()
  assert.deepEqual(requests, [null, "background", null])
  assert.equal(timer.delay(), 20_000)
})

test("one timer steers four quota reads into the next fresh window despite a skewed clock phase", async t => {
  const timer = clock()
  const requests: (string | null)[] = []
  let change: (() => void) | undefined
  const store = createCodevalancheSubscriptionUsageStore({
    now: timer.now, setTimer: timer.schedule, clearTimer: cancel => (cancel as () => void)(),
    subscribeWake: () => () => {},
    subscribeChanges(listener) { change = listener; return () => { change = undefined } },
    afterBoot: read => read(),
    fetchImpl: async (url, init) => {
      requests.push(demand(init))
      if (timer.now() === 60_000) return deferred(247)
      return Response.json(url.includes("/usage") ? { ok: true, providers: {} } : {})
    },
  })
  const stop = store.subscribe(() => {})
  t.after(stop)
  await settle()
  const old = store.getSnapshot().facts.usage
  assert.ok(old)
  assert.deepEqual(requests, Array(4).fill(null))
  await timer.fire()
  assert.equal(timer.now(), 60_000)
  assert.deepEqual(requests.slice(4), Array(4).fill("background"))
  assert.equal(store.getSnapshot().facts.usage, old)
  for (let i = 0; i < 4; i++) await timer.fire()
  assert.equal(requests.length, 8)
  assert.equal(timer.delay(), 7_000)
  await timer.fire()
  assert.equal(timer.now(), 307_000)
  assert.deepEqual(requests.slice(8), Array(4).fill("background"))
  assert.notEqual(store.getSnapshot().facts.usage, old)
  change?.()
  await settle()
  assert.deepEqual(requests.slice(12), Array(4).fill(null))
  stop()
  assert.equal(timer.delay(), undefined)
})

test("returning online rechecks once even when the wake coalesces with focus", async t => {
  const page = Object.assign(new EventTarget(), { navigator: { onLine: true } })
  Object.defineProperty(globalThis, "window", { value: page, configurable: true })
  t.after(() => { Reflect.deleteProperty(globalThis, "window") })
  const reads: (string | null)[] = []
  let now = 1_000
  t.mock.method(Date, "now", () => now)
  t.mock.method(globalThis, "fetch", async (_: unknown, init?: RequestInit) => {
    reads.push(demand(init))
    return Response.json({ ok: true, session: { tenantId: "test", userId: "local", email: "local@example.invalid" } })
  })
  const stop = subscribeToCodevalancheSession(() => {})
  t.after(stop)
  await settle()
  page.dispatchEvent(new Event("online"))
  await settle()
  assert.deepEqual(reads, [null, "reconnect"])
  now += 1_000
  page.navigator.onLine = false
  page.dispatchEvent(new Event("offline"))
  page.dispatchEvent(new Event("focus"))
  await settle()
  page.navigator.onLine = true
  page.dispatchEvent(new Event("online"))
  await settle()
  await refreshCodevalancheSession()
  assert.deepEqual(reads, [null, "reconnect", null, "reconnect", null])
  stop()
  page.dispatchEvent(new Event("offline"))
  page.dispatchEvent(new Event("online"))
  await settle()
  assert.equal(reads.length, 5)
})
