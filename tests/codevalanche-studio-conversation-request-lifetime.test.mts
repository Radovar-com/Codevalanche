import assert from "node:assert/strict"
import test from "node:test"
import { createCodevalancheHeldAsks } from "../lib/client-runtime/codevalancheHeldAsks.ts"
import * as conversationData from "../app/studio/_components/codevalancheStudioConversationData.ts"
import * as failureMessage from "../app/studio/_components/codevalancheStudioFailureMessage.ts"
import { createHookHost, deferred, loadWholeModule } from "./_helpers/repair-r13/searchReplaceHookHarness.mts"

const b = { workspaceId: "w1", conversationId: "b", key: "synthetic-tenant::synthetic-user::w1::b::r1", revision: "r1" }
const page = (revision = "r1") => ({ ok: true, json: async () => ({ ok: true, revision, slice: {
  selectedConversationId: "b", selectedConversationArchived: false, agentLoopHistory: [], startProvenance: null, conversationReport: { workspaceId: "w1", entries: [], entryTotal: 0 },
} }) })

// Complete production hook/helpers; only React scheduling, Next's URL and IO
// are synthetic. Late network completions intentionally ignore cancellation.
function fixture(t: test.TestContext) {
  const host = createHookHost()
  const asks = createCodevalancheHeldAsks()
  let route = "a"
  const navigation: string[] = []
  const reads: Array<{ url: string; signal: AbortSignal; answer: ReturnType<typeof deferred> }> = []
  t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
    const answer = deferred()
    reads.push({ url: String(url), signal: init.signal!, answer })
    return answer.promise
  })
  const { useStudioConversationResourceOwner } = loadWholeModule(
    "app/studio/_components/useStudioConversationResourceOwner.ts",
    { "@/lib/client-runtime/codevalancheHeldAsks.ts": { codevalancheHeldAsks: asks },
      "./useStudioRequestedNewTask.ts": { useStudioRequestedNewTask: () => ({ showsRequestedNewTask: false, endRequestedNewTask() {} }) },
      "./codevalancheStudioConversationData": conversationData, "./codevalancheStudioFailureMessage.ts": failureMessage, react: host.react, "next/navigation": { useSearchParams: () => new URLSearchParams({ conversationId: route }) } },
  )
  const subject = { tenantId: "synthetic-tenant", userId: "synthetic-user" }
  function payload(workspaceId: string, conversationId: string) {
    return {
      workspace: { id: workspaceId }, selectedConversationId: conversationId,
      selectedConversationArchived: false, conversationSummaries: [],
      conversationReport: { entries: [], entryTotal: 0 }, agentLoopHistory: [], startProvenance: null,
    }
  }
  let selected = payload("w1", "a")
  const router = { push: (href: string) => navigation.push(href) }
  let api: any
  const render = () => api = host.render(() => useStudioConversationResourceOwner({
    initialSelected: selected, serverSelected: selected, composerDraftStorageSubject: subject, router,
  }))
  render()
  const openB = () => {
    route = "b"
    api.setClientConversationSwitch({ workspaceId: "w1", fromConversationId: "a", conversationId: "b", key: b.key })
    api.requestConversationSlice(b)
    render()
    assert.equal(reads.length, 1)
  }
  const backToServer = () => {
    // Current onOpenConversation's server branch after pushState clears these
    // states. It needs no request; the hook must retire the old request anyway.
    route = "a"
    api.setClientConversationSwitch(null)
    api.setPendingConversationSlice(null)
    api.setPendingConversationNavigation(null)
    render()
  }
  t.after(() => host.dispose())
  return {
    openB, backToServer, reads, navigation, render, asks,
    api: () => api,
    leaveWorkspace: () => { route = "c"; selected = payload("w2", "c"); render(); render() },
    unmount: () => host.dispose(),
  }
}

const flush = async () => { for (let index = 0; index < 12; index += 1) await Promise.resolve() }

for (const prefetch of [false, true]) {
  test(`opening an uncached listed thread yields browser polls only on selection (prefetch=${prefetch})`, async t => {
    const f = fixture(t)
    let yielded = 0
    const remove = f.asks.hold(() => { remove(); yielded++ })
    if (prefetch) {
      f.api().requestConversationSlice({ ...b, prefetch: true })
      await flush()
      assert.equal(yielded, 0)
      assert.equal(f.asks.whenClear(), null)
    }
    f.openB()
    assert.equal(yielded, 1)
    assert.ok(f.asks.whenClear())
    if (prefetch) {
      f.backToServer()
      assert.equal(f.asks.whenClear(), null, "Back frees a promoted read even if IO ignores abort")
    }
    f.reads[0].answer.resolve(page())
    await flush()
    assert.equal(f.asks.whenClear(), null)
    f.render()
    assert.equal(f.api().selected.selectedConversationId, prefetch ? "a" : "b")
  })
}

for (const destination of ["server conversation", "other workspace", "unmounted shell"] as const) {
  test(`abandoned conversation failure cannot navigate after ${destination}`, async t => {
    const f = fixture(t)
    f.openB()
    if (destination === "server conversation") f.backToServer()
    else if (destination === "other workspace") f.leaveWorkspace()
    else f.unmount()
    f.reads[0].answer.reject(new Error("synthetic network failure"))
    await flush()
    assert.deepEqual(f.navigation, [], "an abandoned read must not route back to conversation b")
    assert.equal(f.reads[0].signal.aborted, true, "the departing owner must cancel its foreground read")
  })
}

test("active conversation failure keeps the normal server-navigation fallback", async t => {
  const f = fixture(t)
  f.openB()
  f.reads[0].answer.reject(new Error("synthetic network failure"))
  await flush()
  assert.equal(f.navigation.length, 1)
  assert.match(f.navigation[0], /conversationId=b/)
})

test("late success after returning to the server conversation does not repopulate its pending resource", async t => {
  const f = fixture(t)
  f.openB()
  f.backToServer()
  f.reads[0].answer.resolve({ ok: true, json: async () => ({ ok: true, revision: "r1", slice: {
    selectedConversationId: "b", selectedConversationArchived: false, agentLoopHistory: [], startProvenance: null, conversationReport: { workspaceId: "w1", entries: [], entryTotal: 0 },
  } }) })
  await flush()
  f.render()
  assert.equal(f.api().selected.selectedConversationId, "a")
  assert.equal(f.api().conversationStoreRef.current.entries.size, 1, "abandoned response must not publish to the cache")
  assert.deepEqual(f.navigation, [])
})

test("click during a started prefetch takes its answer, even when the sidebar drops its warming plan", async t => {
  const f = fixture(t)
  const cancel = f.api().requestConversationSlice({ ...b, prefetch: true })
  await flush()
  assert.equal(f.reads.length, 1)
  f.openB()
  cancel()
  assert.equal(f.reads[0].signal.aborted, false)
  f.reads[0].answer.resolve(page("r2"))
  await flush()
  f.render()
  assert.equal(f.api().selected.selectedConversationId, "b")
  assert.equal(f.api().conversationStoreRef.current.entries.has(b.key), false)
  assert.equal(f.api().conversationStoreRef.current.entries.has(b.key.replace("r1", "r2")), true)
})

test("a delayed prefetch skips a foreground read both during the request and after it fills the cache", async t => {
  const f = fixture(t)
  f.openB()
  const cancel = f.api().requestConversationSlice({ ...b, prefetch: true })
  await flush()
  cancel()
  f.reads[0].answer.resolve(page())
  await flush()
  const lateCancel = f.api().requestConversationSlice({ ...b, prefetch: true })
  await flush()
  lateCancel()
  assert.equal(f.reads.length, 1)
  assert.equal(f.reads[0].signal.aborted, false)
})

test("a promoted read is retired by Back and cannot publish a late page", async t => {
  const f = fixture(t)
  f.api().requestConversationSlice({ ...b, prefetch: true })
  await flush()
  f.openB()
  f.backToServer()
  assert.equal(f.reads[0].signal.aborted, true)
  f.reads[0].answer.resolve(page())
  await flush()
  f.render()
  assert.equal(f.api().selected.selectedConversationId, "a")
  assert.equal(f.api().conversationStoreRef.current.entries.size, 1)
})

test("an older revision cannot supply a click on the newer summary", async t => {
  const f = fixture(t)
  const cancel = f.api().requestConversationSlice({ ...b, key: b.key.replace("r1", "r0"), revision: "r0", prefetch: true })
  await flush()
  f.api().requestConversationSlice(b)
  assert.equal(f.reads.length, 2)
  cancel()
  assert.equal(f.reads[0].signal.aborted, true)
  assert.equal(f.reads[1].signal.aborted, false)
  f.reads[0].answer.resolve(page("r0"))
  f.reads[1].answer.resolve(page())
  await flush()
  assert.equal(f.api().conversationStoreRef.current.entries.has(b.key), true)
})

test("a failed promoted read falls back once and releases the next attempt", async t => {
  const f = fixture(t)
  f.api().requestConversationSlice({ ...b, prefetch: true })
  await flush()
  f.openB()
  f.reads[0].answer.reject(new Error("synthetic network failure"))
  await flush()
  assert.equal(f.navigation.length, 1)
  f.api().requestConversationSlice(b)
  assert.equal(f.reads.length, 2)
  f.reads[1].answer.resolve(page())
  await flush()
})

test("repeated clicks keep one active body, with cancellation owned by the latest caller", async t => {
  const f = fixture(t)
  const firstCancel = f.api().requestConversationSlice(b)
  const body = deferred()
  let jsonReads = 0
  f.reads[0].answer.resolve({ ok: true, json: () => { jsonReads++; return body.promise } })
  await flush()
  f.openB()
  firstCancel()
  assert.equal(f.reads[0].signal.aborted, false)
  body.resolve(await page().json())
  await flush()
  f.render()
  assert.equal(jsonReads, 1)
  assert.equal(f.api().selected.selectedConversationId, "b")
  assert.equal(f.api().conversationStoreRef.current.entries.size, 2)
})

test("a cancelled prefetch settling late cannot retire its replacement", async t => {
  const f = fixture(t)
  const cancel = f.api().requestConversationSlice({ ...b, prefetch: true })
  await flush()
  cancel()
  f.api().requestConversationSlice(b)
  f.reads[0].answer.resolve(page("obsolete"))
  await flush()
  f.api().requestConversationSlice({ ...b, prefetch: true })
  await flush()
  assert.equal(f.reads.length, 2)
  assert.equal(f.reads[1].signal.aborted, false)
  f.reads[1].answer.resolve(page())
  await flush()
  assert.equal(f.api().conversationStoreRef.current.entries.has(b.key.replace("r1", "obsolete")), false)
  assert.equal(f.api().conversationStoreRef.current.entries.has(b.key), true)
})

