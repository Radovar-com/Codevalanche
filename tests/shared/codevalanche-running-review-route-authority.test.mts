import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import * as routeClient from "../../lib/client-runtime/codevalancheRouteRequest.ts"
import { STUDIO_REQUEST_TIMEOUT_MS } from "../../lib/client-runtime/studioRequest.ts"
import { createHookHost, deferred, loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"

function fixture(t: TestContext, respectAbort = true) {
  const host = createHookHost()
  t.after(() => host.dispose())
  const ttl: number[] = []
  const clocks: number[] = []
  const opened: (string | null)[] = []
  const requests: { path: string; method: string; cache: RequestCache | undefined; signal: AbortSignal; reply: ReturnType<typeof deferred<Response>> }[] = []
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document")
  const visibleDocument = Object.assign(new EventTarget(), { visibilityState: "visible" })
  Object.defineProperty(globalThis, "document", { value: visibleDocument, configurable: true })
  t.after(() => {
    if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument)
    else Reflect.deleteProperty(globalThis, "document")
  })
  let now = 0
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const virtualSetTimeout = globalThis.setTimeout
  t.mock.method(globalThis, "setTimeout", (callback: () => void, ms: number) => {
    clocks.push(ms)
    return virtualSetTimeout(callback, ms)
  })
  t.mock.method(performance, "now", () => now)
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    ttl.push(ms)
    const controller = new AbortController()
    setTimeout(() => controller.abort(new DOMException("Synthetic deadline", "TimeoutError")), ms)
    return controller.signal
  })
  t.mock.method(globalThis, "fetch", (path: string, init?: RequestInit) => {
    assert.ok(init?.signal)
    assert.equal(init?.method ?? "GET", "GET", "this presentation may only read")
    assert.equal(init?.body, undefined)
    const signal = init.signal
    const reply = deferred<Response>()
    requests.push({ path, method: init?.method ?? "GET", cache: init.cache, signal, reply })
    if (respectAbort) signal.addEventListener("abort", () => reply.reject(signal.reason), { once: true })
    return reply.promise
  })
  const unexpected = () => assert.fail("unexpected user action in a read fixture")
  const module = loadWholeModule("app/studio/_components/containers/useAgentChatRunningReview.ts", {
    react: host.react,
    "@/lib/client-runtime/codevalancheRouteRequest.ts": routeClient,
    "@/app/_components/studioFeedbackToast": { showStudioFeedbackToast: unexpected },
    "@/lib/agent/codevalancheUserFacingFailure.ts": {},
    "../codevalancheStudioFailureMessage.ts": {},
    "../codevalancheStudioComposerFollowUpNoticeModel.ts": {},
    "./snapshotConflictReview": {},
    "./agentChatUndoSelection": {},
    // Keep the production observer and its clock. Here only the subscription is an in-memory seam.
    "./stateNotificationClient.ts": {
      STATE_SOURCES: ["files"],
      getStateNotificationClient: () => ({
        subscribe: (source: string, _onChange: unknown, onReady: (ready: boolean) => void) => {
          assert.equal(source, "files")
          onReady(true)
          return () => {}
        },
      }),
    },
  })
  const render = (workspaceId = "alpha", baselineSnapshotId = "before/a?b") => host.render(() => module.useAgentChatRunningReview({
    workspaceId, baselineSnapshotId, isRunningAgent: true, pendingPromptId: "fixture-prompt",
    selectedPath: null, latestReviewCompare: null, setError: unexpected, refresh: unexpected,
    onOpenCodeReview: (path: string | null) => { opened.push(path) },
  }))
  const advance = (ms: number) => { now += ms; t.mock.timers.tick(ms) }
  return { render, advance, ttl, clocks, requests, opened }
}

const settle = () => new Promise(resolve => setImmediate(resolve))
const review = (path: string) => Response.json({
  ok: true, runningReview: { firstChangedPath: path, fileCount: 1, addedLineCount: 1, deletedLineCount: 0 },
})

test("running review keeps one 15-second read deadline and its existing idle cadence", async (t) => {
  const { render, advance, ttl, clocks, requests, opened } = fixture(t)
  render()
  assert.equal(requests.length, 1)
  assert.deepEqual(ttl, [STUDIO_REQUEST_TIMEOUT_MS])
  assert.deepEqual(clocks, [5_000, STUDIO_REQUEST_TIMEOUT_MS], "the shared request must reuse the observer's deadline")
  const [first] = requests
  const bodyStarted = deferred<void>()
  const answer = review("too-late.ts")
  answer.text = () => {
    bodyStarted.resolve()
    return new Promise((_resolve, reject) => {
      first.signal.addEventListener("abort", () => reject(first.signal.reason), { once: true })
    })
  }
  first.reply.resolve(answer)
  await bodyStarted.promise

  advance(STUDIO_REQUEST_TIMEOUT_MS - 1)
  assert.equal(first.signal.aborted, false)
  advance(1)
  assert.equal(first.signal.aborted, true)
  assert.equal(first.signal.reason.name, "TimeoutError")
  await settle()
  assert.equal(render().runningReviewCompare, null)

  advance(4_999)
  assert.equal(requests.length, 1)
  advance(1)
  assert.equal(requests.length, 2, "the observer may read again after its existing quiet wait")
  requests[1].reply.resolve(review("current.ts"))
  await settle()
  assert.equal(render().runningReviewCompare?.firstChangedPath, "current.ts")
  render().handleOpenRunningReviewChanges()
  assert.deepEqual(opened, ["current.ts"], "the explicit Review action opens the same file")

  advance(29_999)
  assert.equal(requests.length, 2)
  advance(1)
  assert.equal(requests.length, 3, "a ready stream and successful read keep the 30-second quiet wait")
  assert.deepEqual(ttl, [STUDIO_REQUEST_TIMEOUT_MS, STUDIO_REQUEST_TIMEOUT_MS, STUDIO_REQUEST_TIMEOUT_MS])
})

test("running review encodes the GET segments and cancels the old scope before publishing", async (t) => {
  const { render, requests } = fixture(t, false)
  render("alpha")
  render("beta/ copy")
  assert.equal(requests.length, 2)
  assert.equal(requests[0].signal.aborted, true)
  assert.equal(requests[1].signal.aborted, false)
  assert.deepEqual(requests.map(({ path, method, cache }) => ({ path, method, cache })), [
    { path: "/api/codevalanche/workspaces/alpha/compare?snapshotId=before%2Fa%3Fb&view=running-review", method: "GET", cache: "no-store" },
    { path: "/api/codevalanche/workspaces/beta%2F%20copy/compare?snapshotId=before%2Fa%3Fb&view=running-review", method: "GET", cache: "no-store" },
  ])

  requests[1].reply.resolve(review("beta.ts"))
  await settle()
  assert.equal(render("beta/ copy").runningReviewCompare?.firstChangedPath, "beta.ts")
  requests[0].reply.resolve(review("alpha.ts"))
  await settle()
  assert.equal(render("beta/ copy").runningReviewCompare?.firstChangedPath, "beta.ts")
  assert.equal(requests.length, 2)
})
