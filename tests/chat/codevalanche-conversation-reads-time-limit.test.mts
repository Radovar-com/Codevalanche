import assert from "node:assert/strict"
import test from "node:test"

import {
  CodevalancheStudioConversationRequestError,
  fetchWorkspaceConversationBodySearch,
  fetchWorkspaceConversationList,
} from "../../app/studio/_components/codevalancheStudioConversationData.ts"

/** Swaps the window's fetch for one test. */
async function withFetch<T>(impl: (url: string, init: RequestInit) => Promise<Response>, run: (seen: RequestInit[]) => Promise<T>): Promise<T> {
  const original = globalThis.fetch
  const seen: RequestInit[] = []
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => { seen.push(init); return impl(url, init) }) as typeof fetch
  try { return await run(seen) } finally { globalThis.fetch = original }
}
// What a fired time limit looks like to the caller of fetch.
const timedOut = async () => { throw new DOMException("The operation timed out.", "TimeoutError") }

test("the conversation list read carries a time limit beside the caller's cancel", async () => {
  await withFetch(async () => new Response('{"ok":true,"conversations":[]}'), async (seen) => {
    const controller = new AbortController()
    assert.deepEqual(await fetchWorkspaceConversationList({ workspaceId: "w", signal: controller.signal }), [])
    assert.ok(seen[0].signal instanceof AbortSignal)
    assert.notEqual(seen[0].signal, controller.signal, "the caller's signal is combined with the limit")
  })
})

test("a list read that hits the limit is the readable refusal, not a hang or a raw transport error", async () => {
  await withFetch(timedOut, async () => {
    await assert.rejects(
      fetchWorkspaceConversationList({ workspaceId: "w", signal: new AbortController().signal }),
      (error: unknown) => error instanceof CodevalancheStudioConversationRequestError && error.status === 0,
    )
  })
})

test("the caller's own cancel still rejects as an AbortError the callers ignore", async () => {
  const controller = new AbortController()
  const hanging = (_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true })
  })
  await withFetch(hanging, async () => {
    const pending = fetchWorkspaceConversationList({ workspaceId: "w", signal: controller.signal })
    controller.abort()
    await assert.rejects(pending, (error: unknown) => error instanceof DOMException && error.name === "AbortError")
  })
})

test("a body search page that hits the limit refuses with the search sentence", async () => {
  await withFetch(timedOut, async () => {
    await assert.rejects(fetchWorkspaceConversationBodySearch("w", "needle"), (error: unknown) => error instanceof Error && (error as { status?: number }).status === 0)
  })
})

test("every page of one workspace search spends the same 15 seconds", async t => {
  let now = 0
  t.mock.method(performance, "now", () => now)
  let calls = 0
  await withFetch(async () => {
    now += 8000
    return Response.json({ ok: true, results: [], nextCursor: String(++calls) })
  }, async () => {
    await assert.rejects(fetchWorkspaceConversationBodySearch("w", "needle"), { status: 0 })
    assert.equal(calls, 2, "the second answer came after the total deadline")
  })
})

test("a repeated cursor stops before it duplicates another page", async () => {
  let calls = 0
  await withFetch(async () => {
    calls++
    return Response.json({ ok: true, results: [{ messageId: "match" }], nextCursor: "unchanged" })
  }, async () => {
    await assert.rejects(fetchWorkspaceConversationBodySearch("w", "needle"))
    assert.equal(calls, 2)
  })
})

test("a superseded query cannot request another page even if the bridge returns late", async () => {
  const view = new AbortController()
  let calls = 0
  await withFetch(async () => {
    calls++
    view.abort()
    return Response.json({ ok: true, results: [], nextCursor: "more" })
  }, async () => {
    await assert.rejects(fetchWorkspaceConversationBodySearch("w", "needle", { signal: view.signal }), { name: "AbortError" })
    assert.equal(calls, 1)
  })
})
