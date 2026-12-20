import assert from "node:assert/strict"
import test from "node:test"
import { codevalancheRouteFetch, codevalancheRouteFetchWithin, requestCodevalancheRoute } from "../../lib/client-runtime/codevalancheRouteRequest.ts"
import { requestCodevalancheWorkspace } from "../../app/studio/_components/codevalancheStudioWorkspaceRequest.ts"
import { localizeCodevalancheFailure } from "../../lib/localization/codevalancheLocalizedFailure.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../../lib/localization/bundles/enStudio.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_RO } from "../../lib/localization/bundles/roStudio.ts"

// Ș3 (28 Nov 2026): every request a screen sends through the shared door has a
// time limit, so a route that never answers ends in a clear error instead of
// a spinner that stays up forever.

type Seen = { url: unknown; init: RequestInit | undefined }

test("Send and Stop reach fetch directly from the timed route, with the original POST and signal", async t => {
  const calls: Array<Seen & { stack: string }> = []
  t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url, init, stack: new Error().stack! })
    return new Response(null, { status: 204 })
  })
  for (const route of ["/api/codevalanche-desktop/agent/runs", "/api/codevalanche-desktop/agent/runs/run-A/cancel"]) {
    const caller = new AbortController()
    const init = Object.freeze({ method: "POST", body: '{"id":"press-A"}', signal: caller.signal })
    const pending = codevalancheRouteFetch(route, init)
    const call = calls.at(-1)!
    assert.equal(call.url, route, "the request starts in the same turn")
    assert.equal(call.init?.method, init.method)
    assert.equal(call.init?.body, init.body)
    assert.ok(call.init?.signal)
    assert.equal((await pending).status, 204)
    caller.abort("screen closed")
    assert.equal(call.init.signal.reason, "screen closed", "the body reader still receives caller cancellation")
    assert.deepEqual(call.stack.split("\n").filter(line => line.includes("codevalancheRouteRequest.ts:"))
      .map(line => line.trim().split(" ")[1]), ["requestCodevalancheRoute"])
  }
  assert.equal(calls.length, 2)
})

test("the route transport preserves URL and Request defaults and honors explicit overrides", async t => {
  const seen: Seen[] = []
  t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ url, init })
    return new Response(null, { status: 204 })
  })
  const url = new URL("https://fixture.invalid/a")
  const controller = new AbortController()
  const request = new Request(url, { method: "PATCH", headers: { "x-fixture": "from-request" }, signal: controller.signal })
  const override = new AbortController()
  await codevalancheRouteFetch(url)
  await codevalancheRouteFetch(request)
  await codevalancheRouteFetch(request, { method: "POST", headers: { "x-fixture": "override" }, signal: override.signal })
  assert.deepEqual(seen.map(call => call.url), [url.href, url.href, url.href])
  assert.deepEqual(seen.map(call => call.init?.method), [undefined, "PATCH", "POST"])
  assert.deepEqual(seen.map(call => new Headers(call.init?.headers).get("x-fixture")), [null, "from-request", "override"])
  controller.abort("request")
  assert.equal(seen[1]!.init?.signal?.reason, "request")
  assert.equal(seen[2]!.init?.signal?.aborted, false)
  override.abort("override")
  assert.equal(seen[2]!.init?.signal?.reason, "override")
})

for (const method of ["POST", "PATCH"]) {
  test(method + " hands the original Request body to fetch once, even with separate init fields", async t => {
    const bytes = new Uint8Array([0, 1, 128, 255])
    const source = new Request("https://fixture.invalid/write", {
      method, body: bytes, headers: { "x-fixture": "from-request" },
    })
    let calls = 0
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      calls++
      assert.equal(source.bodyUsed, false)
      assert.equal(source.body?.locked, false)
      assert.ok(!("timeoutMs" in (init ?? {})))
      // Only the synthetic transport reads the bytes, using fetch's Request semantics.
      const sent = new Request(input, init)
      assert.equal(sent.url, source.url)
      assert.equal(sent.method, method)
      assert.equal(sent.headers.get("x-fixture"), "from-request")
      if (method === "PATCH") assert.equal(sent.cache, "no-store")
      assert.deepEqual(new Uint8Array(await sent.arrayBuffer()), bytes)
      return new Response(null, { status: 204 })
    })
    const pending = method === "POST"
      ? codevalancheRouteFetch(source)
      : requestCodevalancheRoute(source, Object.freeze({ cache: "no-store", timeoutMs: 2000 }))
    assert.equal(calls, 1, "no asynchronous body preparation")
    assert.equal((await pending).status, 204)
    assert.equal(calls, 1)
  })
}

test("an explicit body and signal replace the originals without consuming the original Request", async t => {
  const caller = new AbortController()
  const override = new AbortController()
  const source = new Request("https://fixture.invalid/replace", {
    method: "PATCH", body: "original", signal: caller.signal,
  })
  let calls = 0
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    calls++
    const sent = new Request(input, init)
    assert.equal(sent.method, "POST")
    assert.equal(await sent.text(), "replacement")
    caller.abort("old signal")
    assert.equal(sent.signal.aborted, false)
    override.abort("new signal")
    sent.signal.throwIfAborted()
    throw new Error("expected caller cancellation")
  })
  await assert.rejects(codevalancheRouteFetch(source, {
    method: "POST", body: "replacement", signal: override.signal,
  }), error => error === "new signal")
  assert.equal(calls, 1)
  assert.equal(source.bodyUsed, false)
  assert.equal(await source.text(), "original")
})

test("a bounded fetch forwards a Request intact and preserves its own cancellation", async t => {
  const caller = new AbortController()
  const source = new Request("https://fixture.invalid/bounded", { method: "POST", body: "draft", signal: caller.signal })
  const seen: Seen[] = []
  t.mock.method(globalThis, "fetch", hangingFetch(seen))
  const pending = codevalancheRouteFetchWithin(2000)(source, { cache: "no-store", signal: undefined })
  const reason = new Error("closed")
  caller.abort(reason)
  assert.equal(seen.length, 1)
  assert.equal(seen[0]!.url, source)
  const result = pending.catch((error: unknown) => error)
  assert.equal(seen[0]!.init?.signal?.reason, reason)
  assert.equal(source.bodyUsed, false)
  assert.equal(source.body?.locked, false)
  assert.equal(await result, reason)
})

test("an omitted signal in a PATCH init keeps the request signal and write deadline", async t => {
  const caller = new AbortController()
  const source = new Request("https://fixture.invalid/patch", { method: "PATCH", body: "payload", signal: caller.signal })
  const seen: Seen[] = []
  t.mock.method(globalThis, "fetch", hangingFetch(seen))
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const pending = requestCodevalancheRoute(source, { signal: undefined, method: undefined })
  const result = pending.catch((error: unknown) => error)
  t.mock.timers.tick(60_000)
  assert.equal(seen.length, 1)
  assert.equal(seen[0]!.init?.signal?.aborted, false, "an omitted method must not select the read deadline")
  const reason = new Error("cancel PATCH")
  caller.abort(reason)
  assert.equal(seen[0]!.init?.signal?.reason, reason)
  assert.equal(await result, reason)
  assert.equal(source.bodyUsed, false)
})

test("a bounded Request timeout names its URL and never retries or reads its stream", async t => {
  const source = new Request("https://fixture.invalid/slow", { method: "POST", body: "pending" })
  const seen: Seen[] = []
  t.mock.method(globalThis, "fetch", hangingFetch(seen))
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const pending = codevalancheRouteFetchWithin(40)(source)
  t.mock.timers.tick(39)
  assert.equal(seen[0]!.init?.signal?.aborted, false)
  t.mock.timers.tick(1)
  await assert.rejects(pending, { name: "TimeoutError", code: "native_request_timeout", route: source.url, timeoutMs: 40 })
  assert.equal(seen.length, 1)
  assert.equal(source.bodyUsed, false)
  assert.equal(source.body?.locked, false)
})

function hangingFetch(seen: Seen[]): typeof fetch {
  return (async (url: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ url, init })
    return await new Promise<Response>((_, reject) => {
      const signal = init?.signal
      if (!signal) return
      if (signal.aborted) return reject(signal.reason)
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    })
  }) as typeof fetch
}

// Lets the request's own clock run without waiting for it.
async function stoppedAfter(t: { mock: { timers: { enable(options: { apis: string[] }): void; tick(ms: number): void; reset(): void } } }, init: RequestInit, ms: number): Promise<boolean> {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  try {
    let settled = false
    const pending = requestCodevalancheRoute("/api/codevalanche/accounts", init).then(() => {}, () => {}).finally(() => { settled = true })
    t.mock.timers.tick(ms)
    for (let i = 0; i < 5; i++) await Promise.resolve()
    void pending
    return settled
  } finally {
    t.mock.timers.reset()
  }
}

test("a read waits one minute and no longer; a change waits five minutes", async t => {
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  globalThis.fetch = hangingFetch([])
  assert.equal(await stoppedAfter(t, {}, 59_999), false)
  assert.equal(await stoppedAfter(t, {}, 60_000), true)
  assert.equal(await stoppedAfter(t, { method: "head" }, 60_000), true)
  assert.equal(await stoppedAfter(t, { method: "POST" }, 299_999), false)
  assert.equal(await stoppedAfter(t, { method: "POST" }, 300_000), true)
  assert.equal(await stoppedAfter(t, { method: "DELETE" }, 300_000), true)
})

test("a route that never answers ends in a named timeout error", async t => {
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  const seen: Seen[] = []
  globalThis.fetch = hangingFetch(seen)
  const started = Date.now()
  await assert.rejects(requestCodevalancheRoute("/api/codevalanche/accounts", { timeoutMs: 30 }), (error: unknown) => {
    const timeout = error as Error & { code?: string; route?: string; timeoutMs?: number }
    assert.equal(timeout.name, "TimeoutError")
    assert.equal(timeout.code, "native_request_timeout")
    assert.equal(timeout.route, "/api/codevalanche/accounts")
    assert.equal(timeout.timeoutMs, 30)
    assert.equal(timeout.message, CODEVALANCHE_STUDIO_MESSAGES_EN["studio.failure.appBusy"])
    return true
  })
  assert.ok(Date.now() - started < 5_000)
  assert.equal(seen.length, 1)
  assert.ok(seen[0]!.init?.signal instanceof AbortSignal)
  assert.equal("timeoutMs" in (seen[0]!.init ?? {}), false, "the limit is ours; fetch never sees the option")
})

test("the timeout error reads as a clear sentence in the person's language", async t => {
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  globalThis.fetch = hangingFetch([])
  const error = await requestCodevalancheRoute("/api/x", { timeoutMs: 10 }).then(() => null, (failure: unknown) => failure)
  const ro = (key: string) => (CODEVALANCHE_STUDIO_MESSAGES_RO as Record<string, string>)[key] ?? key
  assert.equal(localizeCodevalancheFailure(error, "fallback", ro as never), CODEVALANCHE_STUDIO_MESSAGES_RO["studio.failure.appBusy"])
})

test("the screen closing still reads as its own stop, not as a timeout", async t => {
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  globalThis.fetch = hangingFetch([])
  const controller = new AbortController()
  const pending = requestCodevalancheRoute("/api/codevalanche/accounts", { signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, (error: unknown) => {
    assert.equal((error as Error).name, "AbortError")
    return true
  })
})

test("an answer in time is the answer fetch gave, with the caller's own fields", async t => {
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  const seen: Seen[] = []
  const answer = new Response("{}", { status: 201 })
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => { seen.push({ url, init }); return answer }) as typeof fetch
  assert.equal(await requestCodevalancheRoute("/api/codevalanche/accounts", { method: "PUT", body: "{}", cache: "no-store" }), answer)
  assert.equal(seen[0]!.init?.method, "PUT")
  assert.equal(seen[0]!.init?.body, "{}")
  assert.equal(seen[0]!.init?.cache, "no-store")
})

test("timeoutMs null leaves a long-lived request without a limit", async t => {
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  const seen: Seen[] = []
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => { seen.push({ url, init }); return new Response(null, { status: 204 }) }) as typeof fetch
  await requestCodevalancheRoute("/api/stream", { timeoutMs: null })
  assert.equal(seen[0]!.init?.signal ?? null, null)
})

for (const mode of ["unlimited", "without AbortController"] as const) {
  test("one request keeps the caller's signal " + mode, async t => {
    const caller = new AbortController()
    const seen: Seen[] = []
    t.mock.method(globalThis, "fetch", hangingFetch(seen))
    t.mock.timers.enable({ apis: ["setTimeout"] })
    if (mode === "without AbortController") {
      const descriptor = Object.getOwnPropertyDescriptor(globalThis, "AbortController")!
      Object.defineProperty(globalThis, "AbortController", { configurable: true, value: undefined })
      t.after(() => Object.defineProperty(globalThis, "AbortController", descriptor))
    }

    const timeoutMs = mode === "unlimited" ? null : 10
    const route = "/api/stream"
    const pending = requestCodevalancheRoute(route, { timeoutMs, signal: caller.signal, cache: "no-store" })
    let settled = false
    const outcome = pending.then(
      result => { settled = true; return result },
      (error: unknown) => { settled = true; return error },
    )
    t.mock.timers.tick(100)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(settled, false)
    // Probe T03 (1.1.85.2): a read that names no priority waits behind a Send.
    assert.deepEqual(seen, [{ url: route, init: { signal: caller.signal, cache: "no-store", priority: "low" } }])

    const reason = new Error("caller closed")
    caller.abort(reason)
    assert.equal(await outcome, reason)
    assert.equal(seen.length, 1)
  })
}

test("workspace routes go through the same door and get the same limit", async t => {
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  const seen: Seen[] = []
  globalThis.fetch = hangingFetch(seen)
  await assert.rejects(requestCodevalancheWorkspace("w 1", "/git?view=changes", { timeoutMs: 20 }), { name: "TimeoutError", code: "native_request_timeout" })
  assert.match(String(seen[0]!.url), /^\/api\/codevalanche\/workspaces\/w%201\/git\?view=changes/u)
})
