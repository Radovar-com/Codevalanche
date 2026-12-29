/**
 * Speed audit item 5 (2026-11-08): when the account went from its offline
 * snapshot to online, one project read was refused (503 state_changed) and the
 * bootstrap's retry read the project list and the saved session AGAIN, every
 * boot. A retry now asks only for what did not answer.
 */
import assert from "node:assert/strict"
import test from "node:test"

import { createCodevalancheStudioBootstrapAnswers } from "../../app/studio/_components/boot/codevalancheStudioBootstrapAnswers.ts"
import { createCodevalancheStudioBootstrapFlight } from "../../app/studio/_components/boot/codevalancheStudioBootstrapFlight.ts"
import { CODEVALANCHE_STUDIO_BOOTSTRAP_RECOVERY_URL } from "../../app/studio/_components/boot/codevalancheStudioBootstrapReadAhead.ts"
import { loadCodevalancheStudioBootstrap } from "../../app/studio/_components/boot/loadCodevalancheStudioBootstrap.ts"
import { isTransientStudioReadFailure, recoverStudioRead } from "../../app/studio/_components/boot/codevalancheStudioReadRecovery.ts"

function observeMemoBody(response: Response, copies: Promise<string>[]) {
  const clone = response.clone.bind(response)
  response.clone = () => {
    const copy = clone()
    const text = copy.text.bind(copy)
    copy.text = () => {
      const reading = text()
      copies.push(reading)
      return reading
    }
    return copy
  }
  return response
}
const subject = { tenantId: "tenant-a", userId: "user-a" }
const workspace = { id: "kept", name: "Kept", slug: "kept", templateId: "general_code_project", brief: "", rootDir: "/projects/kept" }
const conversations = [{ id: "saved", workspaceId: "kept", title: "Saved" }]
const report = { workspaceId: "kept", workspaceName: "Kept", templateId: "general_code_project", readinessStatus: "ready", entries: [], entryTotal: 0, promptPresets: [], generatedAt: "2026-11-08T00:00:00.000Z" }
// The members the engine always writes beside the report.
const savedSlice = { workspaceId: "kept", selectedConversationId: "saved", selectedConversationArchived: false, conversationReport: report, agentLoopHistory: [], startProvenance: null }
const savedPage = { limit: 80, returned: 0, total: 0, olderRemaining: 0 }

function studio(refuseOnce: string) {
  const requests: string[] = []
  let refused = false
  const fetcher = async (url: string, init: RequestInit) => {
    requests.push(url)
    init.signal?.throwIfAborted()
    const { pathname } = new URL(url, "http://studio.test")
    if (pathname === refuseOnce && !refused) {
      refused = true
      return Response.json({ ok: false, error: "native_route_unavailable", reason: "state_changed" }, { status: 503 })
    }
    if (pathname.endsWith("/session-recovery")) {
      return Response.json({ ok: true, configured: true, scope: "selection", plan: { session: { project: { workspaceId: "kept" }, conversationId: "saved" } } })
    }
    if (pathname.endsWith("/workspaces")) return Response.json({ ok: true, workspaces: [workspace] })
    if (pathname.endsWith("/conversations")) return Response.json({ ok: true, conversations })
    if (pathname.endsWith("/conversation")) return Response.json({ ok: true, slice: savedSlice, page: savedPage })
    return Response.json({ ok: true, workspace, studioModelPreference: null })
  }
  return { fetcher, requests }
}

class MissingSelection extends Error {}

/**
 * The component's own sequence (CodevalancheStudioClientBootstrap.tsx): one
 * answers memo per bootstrap, a missing selection clears it and is retried,
 * a transient refusal is retried, and the memo ends with the bootstrap.
 */
async function bootWithRetry(api: { fetcher: (url: string, init: RequestInit) => Promise<Response> }, parallelReads: boolean, search = "") {
  const answers = createCodevalancheStudioBootstrapAnswers(api.fetcher)
  try {
    return await recoverStudioRead(async (signal) => {
      const answer = await loadCodevalancheStudioBootstrap({
        searchParams: new URLSearchParams(search), subject, signal, parallelReads,
        fetcher: answers.read, now: () => "2026-11-08T00:00:00.000Z",
      })
      if (answer.kind === "ready" && answer.props.missingIdentity) {
        answers.clear()
        throw new MissingSelection()
      }
      return answer
    }, { shouldRetry: (error) => error instanceof MissingSelection || isTransientStudioReadFailure(error) })
  } finally {
    answers.forget()
  }
}

for (const parallelReads of [true, false]) {
  test(`a refused project read is retried alone: the list and the saved session are read once (parallel=${parallelReads})`, async () => {
    const api = studio("/api/codevalanche/workspaces/kept")
    const result = await bootWithRetry(api, parallelReads)
    assert.equal(result.kind, "ready")
    if (result.kind === "ready") assert.equal(result.props.selected?.selectedConversationId, "saved")
    const count = (url: string) => api.requests.filter((request) => request === url).length
    assert.equal(count("/api/codevalanche/workspaces"), 1, api.requests.join("\n"))
    assert.equal(count(CODEVALANCHE_STUDIO_BOOTSTRAP_RECOVERY_URL), 1, api.requests.join("\n"))
    assert.equal(count("/api/codevalanche/workspaces/kept"), 2, "the refused read itself is asked again")
  })
}

test("only complete ok GET answers are kept, and forgetting stops keeping", async () => {
  const served: string[] = []
  const copies: Promise<string>[] = []
  const answers = createCodevalancheStudioBootstrapAnswers(async (url, init) => {
    served.push(`${init.method ?? "GET"} ${url}`)
    if (url === "/refused") return observeMemoBody(Response.json({ ok: false, error: "busy" }, { status: 503 }), copies)
    if (url === "/not-ok") return observeMemoBody(Response.json({ ok: false, error: "studio_read_response_invalid" }), copies)
    if (url === "/not-json") return observeMemoBody(new Response("<html>", { status: 200 }), copies)
    return observeMemoBody(Response.json({ ok: true, url }, { headers: { "x-kept": "yes" } }), copies)
  })
  for (const url of ["/kept", "/refused", "/not-ok", "/not-json"]) {
    await (await answers.read(url, { method: "GET" })).text()
  }
  await (await answers.read("/written", { method: "POST" })).text()
  await Promise.all(copies)
  for (const url of ["/kept", "/refused", "/not-ok", "/not-json"]) await answers.read(url, { method: "GET" })
  await answers.read("/written", { method: "POST" })
  assert.deepEqual(served, [
    "GET /kept", "GET /refused", "GET /not-ok", "GET /not-json", "POST /written",
    "GET /refused", "GET /not-ok", "GET /not-json", "POST /written",
  ], "only the complete ok GET answer was served from memory")
  const again = await answers.read("/kept", { method: "GET" })
  assert.equal(again.status, 200)
  assert.equal(again.headers.get("x-kept"), "yes")
  assert.deepEqual(await again.json(), { ok: true, url: "/kept" })

  answers.forget()
  await answers.read("/kept", { method: "GET" })
  await answers.read("/fresh", { method: "GET" })
  await Promise.all(copies)
  await answers.read("/fresh", { method: "GET" })
  assert.deepEqual(served.slice(-3), ["GET /kept", "GET /fresh", "GET /fresh"], "after forget nothing is kept or served")
})

test("a body cut off by an aborted attempt is not kept", async () => {
  let reads = 0
  const copies: Promise<string>[] = []
  let bodyController: ReadableStreamDefaultController<Uint8Array>
  const answers = createCodevalancheStudioBootstrapAnswers(async () => {
    reads += 1
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        bodyController = controller
        controller.enqueue(new TextEncoder().encode('{"ok":true,'))
      },
    })
    return observeMemoBody(new Response(body, { status: 200 }), copies)
  })
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await answers.read("/cut", { method: "GET" })
    const interrupted = assert.rejects(response.text(), { name: "AbortError" })
    bodyController!.error(new DOMException("The operation was aborted.", "AbortError"))
    await interrupted
    await Promise.allSettled(copies)
  }
  assert.equal(reads, 2)
})

test("the Studio's bootstrap effect reads through one answers memo per run and empties it", async () => {
  const { readFile } = await import("node:fs/promises")
  const source = await readFile("app/studio/_components/boot/CodevalancheStudioClientBootstrap.tsx", "utf8")
  assert.match(source, /const answers = flight \? flight\.answers\(identity\) : createCodevalancheStudioBootstrapAnswers\(\)/u,
    "on the desktop path the effect retries through the memo the primed read filled")
  assert.match(source, /const load = flight \? flight\.load : loadCodevalancheStudioBootstrap/u)
  assert.match(source, /fetcher: answers\.read,/u)
  assert.match(source, /answers\.clear\(\)\n\s+throw new MissingBootstrapSelection\(answer\)/u,
    "a missing selection is read again, never served from what was kept")
  assert.match(source, /\.finally\(\(\) => answers\.forget\(\)\)/u, "kept answers end with the bootstrap")
  assert.match(source, /controller\.abort\(\)\n\s+answers\.forget\(\)/u, "and with the effect's teardown")
})

test("a project list that had not caught up is read again on the missing-selection retry", async () => {
  const requests: string[] = []
  const lagging = {
    async fetcher(url: string, init: RequestInit) {
      requests.push(url)
      init.signal?.throwIfAborted()
      const { pathname } = new URL(url, "http://studio.test")
      if (pathname.endsWith("/workspaces")) {
        const first = requests.filter((request) => request === "/api/codevalanche/workspaces").length === 1
        return Response.json({ ok: true, workspaces: first ? [] : [workspace] })
      }
      if (pathname.endsWith("/conversations")) return Response.json({ ok: true, conversations })
      if (pathname.endsWith("/conversation")) return Response.json({ ok: true, slice: savedSlice, page: savedPage })
      return Response.json({ ok: true, workspace, studioModelPreference: null })
    },
  }
  for (const parallelReads of [true, false]) {
    requests.length = 0
    const result = await bootWithRetry(lagging, parallelReads, "workspaceId=kept&conversationId=saved")
    assert.equal(result.kind, "ready")
    if (result.kind === "ready") {
      assert.equal(result.props.missingIdentity, null, `parallel=${parallelReads}`)
      assert.equal(result.props.selected?.selectedConversationId, "saved")
    }
    assert.equal(requests.filter((request) => request === "/api/codevalanche/workspaces").length, 2)
  }
})

// Independent review (2026-11-08): on the desktop the first attempt is the
// flight's primed read (StaticStudioRendererPreferencesGate primes it without
// a fetcher). It read past the memo, so the first retry still read the project
// list and the saved session again; only a third attempt was helped.
test("desktop path: the primed first attempt and the effect's retry read through one memo", async () => {
  const api = studio("/api/codevalanche/workspaces/kept")
  const realFetch = globalThis.fetch
  globalThis.fetch = ((url: string, init: RequestInit) => api.fetcher(url, init)) as typeof fetch
  try {
    const flight = createCodevalancheStudioBootstrapFlight()
    const identity = { searchParams: new URLSearchParams(""), subject, sessionGeneration: 1 }
    flight.prime({ ...identity, parallelReads: true })
    const answers = flight.answers(identity)
    const result = await recoverStudioRead(
      (signal) => flight.load({ ...identity, signal, parallelReads: true, fetcher: answers.read }),
      { shouldRetry: isTransientStudioReadFailure },
    ).finally(() => answers.forget())
    assert.equal(result.kind, "ready")
    const count = (url: string) => api.requests.filter((request) => request === url).length
    assert.equal(count("/api/codevalanche/workspaces"), 1, api.requests.join("\n"))
    assert.equal(count(CODEVALANCHE_STUDIO_BOOTSTRAP_RECOVERY_URL), 1, api.requests.join("\n"))
    assert.equal(count("/api/codevalanche/workspaces/kept"), 2, "the refused read itself is asked again")
    assert.equal(answers.keeping(), false)
    assert.notEqual(flight.answers(identity), answers, "a forgotten memo is never handed out again")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("the flight's memo belongs to one identity and route, and ends with cancel", () => {
  const base = { searchParams: new URLSearchParams("workspaceId=kept"), subject, sessionGeneration: 1 }
  const others = [
    { ...base, sessionGeneration: 2 },
    { ...base, subject: { tenantId: "tenant-b", userId: "user-a" } },
    { ...base, subject: { tenantId: "tenant-a", userId: "user-b" } },
    { ...base, searchParams: new URLSearchParams("workspaceId=other") },
  ]
  for (const other of others) {
    const flight = createCodevalancheStudioBootstrapFlight({ load: async () => ({ kind: "not-found" }) as never })
    const memo = flight.answers(base)
    assert.equal(flight.answers(base), memo, "the same identity and route share one memo")
    const fresh = flight.answers(other)
    assert.notEqual(fresh, memo)
    assert.equal(memo.keeping(), false, "another identity or route never reads the previous memo")
  }
  const seen: unknown[] = []
  const flight = createCodevalancheStudioBootstrapFlight({ load: async (input) => { seen.push(input.fetcher); return { kind: "not-found" } as never } })
  flight.prime({ ...base, parallelReads: true })
  const memo = flight.answers(base)
  assert.deepEqual(seen, [memo.read], "the primed read goes through the memo")
  flight.cancel()
  assert.equal(memo.keeping(), false, "authorization loss or unmount forgets what was kept")
})
