/**
 * Speed item 22 (3 Nov 2026): the Studio's message search asked for 50 hits a
 * page and walked up to 20 pages per project. It now asks for the route's
 * largest page (200) and walks at most 5: the same 1000 hits in a quarter of
 * the requests, and one request when everything fits on the first page.
 */
import assert from "node:assert/strict"
import test from "node:test"

import { fetchWorkspaceConversationBodySearch } from "../../app/studio/_components/codevalancheStudioConversationData.ts"

function serve(totalHits: number) {
  const asked: URL[] = []
  const fetchMock = async (input: string | URL) => {
    const url = new URL(String(input), "http://studio.test")
    asked.push(url)
    const limit = Number(url.searchParams.get("limit") ?? 50)
    const cursor = url.searchParams.get("cursor")
    const offset = cursor ? Number(cursor) : 0
    const count = Math.max(0, Math.min(limit, totalHits - offset))
    const results = Array.from({ length: count }, (_, index) => ({ conversationId: `c${offset + index}`, messageId: `m${offset + index}` }))
    const next = offset + limit < totalHits ? String(offset + limit) : null
    return new Response(JSON.stringify({ ok: true, results, nextCursor: next, totalMatches: totalHits }), { status: 200 })
  }
  return { asked, fetchMock }
}

test("a common word costs 5 requests of 200 hits, not 20 of 50", async (t) => {
  const { asked, fetchMock } = serve(5_000)
  const previous = globalThis.fetch
  globalThis.fetch = fetchMock as typeof fetch
  t.after(() => { globalThis.fetch = previous })
  const hits = await fetchWorkspaceConversationBodySearch("cws_a", "the")
  assert.equal(asked.length, 5)
  assert.ok(asked.every((url) => url.searchParams.get("limit") === "200"))
  assert.equal(hits.length, 1_000, "the same 1000-hit coverage as before")
})

test("a rare word costs one request", async (t) => {
  const { asked, fetchMock } = serve(37)
  const previous = globalThis.fetch
  globalThis.fetch = fetchMock as typeof fetch
  t.after(() => { globalThis.fetch = previous })
  const hits = await fetchWorkspaceConversationBodySearch("cws_a", "needle")
  assert.equal(asked.length, 1)
  assert.equal(hits.length, 37)
})

test("the engine is asked for each conversation once, so a long one hides no other", async (t) => {
  const { asked, fetchMock } = serve(37)
  const previous = globalThis.fetch
  globalThis.fetch = fetchMock as typeof fetch
  t.after(() => { globalThis.fetch = previous })
  await fetchWorkspaceConversationBodySearch("cws_a", "needle")
  assert.equal(asked[0]?.searchParams.get("group"), "conversation")
})
