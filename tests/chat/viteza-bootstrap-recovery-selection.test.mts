/**
 * Speed audit item 6 (2026-11-08): the boot asks the saved-session route for
 * the selection only (which project and conversation to open), never for the
 * recovery card's full plan, whose run replay and `git status` cost 0.4 s on a
 * usual boot and 6.2 s once. The Rust side is held by
 * `codevalanche-projects/tests/{recovery_api,http_flow}.rs`.
 */
import assert from "node:assert/strict"
import test from "node:test"
import { createCodevalancheStudioBootstrapAnswers } from "../../app/studio/_components/boot/codevalancheStudioBootstrapAnswers.ts"
import { isRetryableStudioBootstrapFailure, recoverStudioRead, STUDIO_BOOTSTRAP_RECOVERY, StudioReadFailure } from "../../app/studio/_components/boot/codevalancheStudioReadRecovery.ts"
import { setImmediate } from "node:timers/promises"

import { CODEVALANCHE_STUDIO_BOOTSTRAP_RECOVERY_URL } from "../../app/studio/_components/boot/codevalancheStudioBootstrapReadAhead.ts"
import { loadCodevalancheStudioBootstrap } from "../../app/studio/_components/boot/loadCodevalancheStudioBootstrap.ts"

const subject = { tenantId: "tenant-a", userId: "user-a" }
const workspace = { id: "kept", name: "Kept", slug: "kept", templateId: "general_code_project", brief: "", rootDir: "/projects/kept" }
const report = { workspaceId: "kept", workspaceName: "Kept", templateId: "general_code_project", readinessStatus: "ready", entries: [], entryTotal: 0, promptPresets: [], generatedAt: "2026-11-08T00:00:00.000Z" }
// The members the engine always writes beside the report.
const savedSlice = { workspaceId: "kept", selectedConversationId: "saved", selectedConversationArchived: false, conversationReport: report, agentLoopHistory: [], startProvenance: null }
const savedPage = { limit: 80, returned: 0, total: 0, olderRemaining: 0 }

test("the boot asks the saved-session route for the selection only, and opens the saved project", async () => {
  assert.equal(CODEVALANCHE_STUDIO_BOOTSTRAP_RECOVERY_URL, "/api/codevalanche-desktop/session-recovery?scope=selection")
  for (const parallelReads of [true, false]) {
    const requests: string[] = []
    const result = await loadCodevalancheStudioBootstrap({
      searchParams: new URLSearchParams(""), subject, parallelReads, now: () => "2026-11-08T00:00:00.000Z",
      async fetcher(url) {
        requests.push(url)
        const { pathname } = new URL(url, "http://studio.test")
        if (pathname.endsWith("/session-recovery")) {
          return Response.json({ ok: true, configured: true, scope: "selection", plan: { session: { project: { workspaceId: "kept" }, conversationId: "saved" } } })
        }
        if (pathname.endsWith("/workspaces")) return Response.json({ ok: true, workspaces: [workspace] })
        if (pathname.endsWith("/conversations")) return Response.json({ ok: true, conversations: [{ id: "saved", workspaceId: "kept", title: "Saved" }] })
        if (pathname.endsWith("/conversation")) return Response.json({ ok: true, slice: savedSlice, page: savedPage })
        return Response.json({ ok: true, workspace, studioModelPreference: null })
      },
    })
    assert.equal(result.kind, "ready")
    if (result.kind === "ready") assert.equal(result.props.selected?.selectedConversationId, "saved", `parallel=${parallelReads}`)
    assert.deepEqual(requests.filter((url) => url.includes("session-recovery")), [CODEVALANCHE_STUDIO_BOOTSTRAP_RECOVERY_URL],
      `parallel=${parallelReads}: one read, and it is the selection read`)
  }
})

test("the recovery card keeps its own full read", async () => {
  const { readFile } = await import("node:fs/promises")
  const source = await readFile("app/studio/_components/containers/useCodevalancheSessionRecovery.ts", "utf8")
  assert.match(source, /const RECOVERY_ENDPOINT = codevalancheRoutePath\("\/api\/codevalanche-desktop\/session-recovery"\)\n/u)
})

const resource = "/api/codevalanche/workspaces/kept"
const transcriptUrl = `${resource}/conversation?slice=1&conversationId=saved&limit=80`
const saved = { id: "saved", workspaceId: "kept", title: "Saved" }
const savedTranscript = () => Response.json({
  ok: true, slice: savedSlice, page: savedPage,
})

function pausedSavedSelection(transcript = savedTranscript, signal?: AbortSignal) {
  const registry = Promise.withResolvers<Response>()
  const list = Promise.withResolvers<Response>()
  const recoveryStarted = Promise.withResolvers<void>()
  const listStarted = Promise.withResolvers<void>()
  const requests: string[] = []
  const transcriptOptions: RequestInit[] = []
  let published = false
  const result = loadCodevalancheStudioBootstrap({
    searchParams: new URLSearchParams(), subject, parallelReads: true, signal,
    async fetcher(url, options) {
      requests.push(url)
      if (url === "/api/codevalanche/workspaces") return registry.promise
      if (url === CODEVALANCHE_STUDIO_BOOTSTRAP_RECOVERY_URL) {
        recoveryStarted.resolve()
        return Response.json({ ok: true, configured: true, plan: { session: { project: { workspaceId: "kept" }, conversationId: saved.id } } })
      }
      if (url === resource) return Response.json({ ok: true, workspace })
      if (url === `${resource}/conversations?archived=include`) {
        listStarted.resolve()
        return list.promise
      }
      assert.equal(url, transcriptUrl)
      transcriptOptions.push(options)
      return transcript()
    },
  }).then(answer => { published = true; return answer })
  return { registry, list, recoveryStarted, listStarted, requests, transcriptOptions, result, published: () => published }
}

test("the authorized saved transcript starts with the list but waits for the list before publishing", async () => {
  const fixture = pausedSavedSelection()
  await fixture.recoveryStarted.promise
  await setImmediate()
  assert.equal(fixture.requests.includes(transcriptUrl), false, "the workspace is not yet confirmed by the registry")
  fixture.registry.resolve(Response.json({ ok: true, workspaces: [workspace] }))
  await fixture.listStarted.promise
  await setImmediate()
  const startedBeforeList = fixture.requests.includes(transcriptUrl)
  assert.equal(fixture.published(), false)
  fixture.list.resolve(Response.json({ ok: true, conversations: [{ ...saved, archived: true }] }))
  const result = await fixture.result
  assert.equal(startedBeforeList, true, "the saved transcript should start while the list is still held")
  assert.equal(fixture.requests.length, 5)
  assert.equal(fixture.requests.filter(url => url === transcriptUrl).length, 1)
  assert.equal(result.kind, "ready")
  assert.equal(result.props.selected?.selectedConversationId, saved.id)
  assert.equal(result.props.selected?.selectedConversationArchived, true, "the list owns archived status")
})

test("a workspace absent from the authorized registry is never prefetched", async () => {
  const fixture = pausedSavedSelection()
  fixture.registry.resolve(Response.json({ ok: true, workspaces: [] }))
  const result = await fixture.result
  assert.equal(result.kind, "ready")
  assert.deepEqual(result.props.missingIdentity, { kind: "workspace", id: workspace.id })
  assert.ok(fixture.requests.every(url => !url.startsWith(resource)))
})

test("a stale saved transcript refusal cannot override the list's missing conversation", async () => {
  const fixture = pausedSavedSelection(() => Response.json({ ok: false, error: "native_route_unavailable" }, { status: 503 }))
  fixture.registry.resolve(Response.json({ ok: true, workspaces: [workspace] }))
  await fixture.listStarted.promise
  await setImmediate()
  const startedBeforeList = fixture.requests.includes(transcriptUrl)
  assert.equal(fixture.published(), false)
  fixture.list.resolve(Response.json({ ok: true, conversations: [{ ...saved, id: "different" }] }))
  const result = await fixture.result
  assert.equal(startedBeforeList, true, "the refusal must have happened before the list answered")
  assert.equal(fixture.transcriptOptions.length, 1, "the unselected transcript is discarded")
  assert.equal(result.kind, "ready")
  assert.deepEqual(result.props.missingIdentity, { kind: "conversation", id: saved.id })
  assert.equal(result.props.selected, null)
})

test("an early 503 retries only the confirmed transcript in the same bootstrap attempt", async () => {
  const controller = new AbortController()
  let projectReady = false
  const fixture = pausedSavedSelection(() => projectReady ? savedTranscript() :
    Response.json({ ok: false, error: "native_route_unavailable" }, { status: 503 }), controller.signal)
  fixture.registry.resolve(Response.json({ ok: true, workspaces: [workspace] }))
  await fixture.listStarted.promise
  await setImmediate()
  const readsBeforeList = fixture.transcriptOptions.length
  projectReady = true
  fixture.list.resolve(Response.json({ ok: true, conversations: [saved] }))
  const outcome = await fixture.result.then(value => ({ kind: "loaded" as const, value }), () => ({ kind: "refused" as const }))
  assert.equal(outcome.kind, "loaded", "a 503 received too early must not fail the bootstrap after the list confirms the conversation")
  assert.equal(readsBeforeList, 1)
  assert.equal(outcome.value.kind, "ready")
  assert.equal(outcome.value.props.selected?.selectedConversationId, saved.id)
  assert.equal(fixture.requests.length, 6, "each other GET runs once")
  assert.equal(fixture.transcriptOptions.length, 2)
  for (const options of fixture.transcriptOptions) {
    assert.equal(options.signal, controller.signal)
    assert.equal(options.method, "GET")
    assert.equal(options.credentials, "same-origin")
    assert.equal(options.cache, "no-store")
  }
})

for (const { status, reads } of [{ status: 401, reads: 1 }, { status: 503, reads: 2 }]) {
  test(`a persistent saved transcript refusal ${status} still reaches bootstrap recovery`, async () => {
    const fixture = pausedSavedSelection(() => Response.json({ ok: false, error: "native_route_unavailable" }, { status }))
    fixture.registry.resolve(Response.json({ ok: true, workspaces: [workspace] }))
    await fixture.listStarted.promise
    fixture.list.resolve(Response.json({ ok: true, conversations: [saved] }))
    await assert.rejects(fixture.result, { status, message: "native_route_unavailable" })
    assert.equal(fixture.transcriptOptions.length, reads)
  })
}

for (const parallelReads of [true, false]) {
  test(`stale selection after permanent deletion uses one transcript read (parallel=${parallelReads})`, async () => {
    const deleted = "conversation_permanently_deleted"
    for (const [status, code] of [[500, deleted], [503, "busy"], [401, ""], [403, ""], [404, ""], [405, ""], [410, ""], [410, "other"], [410, deleted]] as const) {
      let reads = 0
      const answers = createCodevalancheStudioBootstrapAnswers(async (url, init) => {
        assert.equal(init.method, "GET")
        if (url === CODEVALANCHE_STUDIO_BOOTSTRAP_RECOVERY_URL) return Response.json({ ok: true, configured: true, plan: { session: { project: { workspaceId: workspace.id }, conversationId: saved.id } } })
        if (url === "/api/codevalanche/workspaces") return Response.json({ ok: true, workspaces: [workspace] })
        if (url === resource) return Response.json({ ok: true, workspace })
        if (url === `${resource}/conversations?archived=include`) return Response.json({ ok: true, conversations: [{ ...saved, id: "other" }, saved] })
        assert.equal(url, transcriptUrl)
        reads++
        return Response.json({ ok: false, code, error: "same message" }, { status })
      })
      const result = recoverStudioRead(signal => loadCodevalancheStudioBootstrap({
        subject, parallelReads, signal, searchParams: new URLSearchParams(), fetcher: answers.read,
      }), { delays: STUDIO_BOOTSTRAP_RECOVERY.delays.map(() => 0), shouldRetry: isRetryableStudioBootstrapFailure })
      const permanent = status === 410 && code === deleted
      if (permanent || status === 404) {
        const answer = await result
        assert.equal(answer.kind, "ready")
        assert.equal(answer.props.selected, null)
        assert.deepEqual(answer.props.missingIdentity, { kind: "conversation", id: saved.id })
        assert.equal(answer.permanentlyDeleted === true, permanent)
      } else {
        await assert.rejects(result, { status, code })
      }
      const attempts = permanent || [401, 403, 404, 405].includes(status) ? 1 : 21
      assert.equal(reads, attempts * (parallelReads && [500, 503].includes(status) ? 2 : 1), `${status} ${code}`)
      answers.forget()
    }
  })
}

test("bootstrap retries unrelated 410 responses but never a confirmed deletion", () => {
  for (const [status, code, retry] of [[410, "conversation_permanently_deleted", false], [410, "other", true], [410, "", true], [500, "conversation_permanently_deleted", true]] as const) {
    assert.equal(isRetryableStudioBootstrapFailure(new StudioReadFailure(status, "same message", { code })), retry)
  }
})

for (const link of [false, true]) {
  test(`an absent conversation uses an already confirmed deletion without waiting for speculation (link=${link})`, async () => {
    const deleted = "conversation_permanently_deleted"
    for (const [status, code] of [[503, deleted], [410, ""], [410, "other"], [200, ""], [0, ""], [410, deleted]] as const) {
      const pending = Promise.withResolvers<Response>()
      let reads = 0
      const result = loadCodevalancheStudioBootstrap({
        subject, parallelReads: true,
        searchParams: new URLSearchParams(link ? "workspaceId=kept&conversationId=saved" : ""),
        async fetcher(url) {
          if (url === "/api/codevalanche/workspaces") return Response.json({ ok: true, workspaces: [workspace] })
          if (url === CODEVALANCHE_STUDIO_BOOTSTRAP_RECOVERY_URL) return Response.json({ ok: true, configured: true, plan: { session: { project: { workspaceId: workspace.id }, conversationId: saved.id } } })
          if (url === resource) return Response.json({ ok: true, workspace })
          if (url === `${resource}/conversations?archived=include`) return Response.json({ ok: true, conversations: [] })
          assert.equal(url, transcriptUrl)
          reads++
          if (!status) return pending.promise
          if (status === 200) return savedTranscript()
          return Response.json({ ok: false, code, error: "same message" }, { status })
        },
      })
      // A hung speculative response must not hold up the authoritative list.
      const answer = await Promise.race([result, setImmediate().then(() => null)])
      pending.resolve(Response.json({ ok: false, code: deleted }, { status: 410 }))
      assert.ok(answer)
      assert.equal(answer.kind, "ready")
      assert.equal(answer.props.selected, null)
      assert.deepEqual(answer.props.missingIdentity, { kind: "conversation", id: saved.id })
      assert.equal(reads, 1)
      assert.equal(answer.permanentlyDeleted === true, status === 410 && code === deleted, `${status} ${code}`)
    }
  })
}

for (const link of [false, true]) {
  test(`a definitive 410 arriving after the missing list stops the next bootstrap read (link=${link})`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const deleted = "conversation_permanently_deleted"
    for (const [status, code] of [[503, deleted], [410, ""], [410, "other"], [200, ""], [0, ""], [410, deleted]] as const) {
      const first = Promise.withResolvers<Response>()
      const waiting = Promise.withResolvers<void>()
      const final = status === 410 && code === deleted
      let lists = 0, reads = 0
      const result = recoverStudioRead(async signal => {
        const answer = await loadCodevalancheStudioBootstrap({
          signal, subject, parallelReads: true,
          searchParams: new URLSearchParams(link ? "workspaceId=kept&conversationId=saved" : ""),
          async fetcher(url) {
            if (url === "/api/codevalanche/workspaces") return Response.json({ ok: true, workspaces: [workspace] })
            if (url === CODEVALANCHE_STUDIO_BOOTSTRAP_RECOVERY_URL) return Response.json({ ok: true, configured: true, plan: { session: { project: { workspaceId: workspace.id }, conversationId: saved.id } } })
            if (url === resource) return Response.json({ ok: true, workspace })
            if (url === `${resource}/conversations?archived=include`) return Response.json({ ok: true, conversations: ++lists === 1 || final ? [] : [saved] })
            assert.equal(url, transcriptUrl)
            if (++reads === 1) return first.promise
            return final ? Response.json({ ok: false, code }, { status }) : savedTranscript()
          },
        })
        if (answer.kind === "ready" && answer.props.missingIdentity) throw answer
        return answer
      }, {
        delays: STUDIO_BOOTSTRAP_RECOVERY.delays.slice(0, 4), shouldRetry: () => true, onRetry: () => waiting.resolve(),
        stopBeforeRetry: error => (error as { deletionConfirmed?: () => boolean }).deletionConfirmed,
      }).catch((answer: unknown) => {
        if (typeof answer !== "object" || !answer || !("kind" in answer) || answer.kind !== "ready") throw answer
        return answer as Awaited<ReturnType<typeof loadCodevalancheStudioBootstrap>>
      })
      await waiting.promise
      t.mock.timers.tick(20)
      if (status) first.resolve(status === 200 ? savedTranscript() : Response.json({ ok: false, code }, { status }))
      await setImmediate()
      for (const delay of [230, 500, 750, 1000]) {
        t.mock.timers.tick(delay)
        await setImmediate()
      }
      const answer = await result
      assert.equal(reads, final ? 1 : 2, `${status} ${code}`)
      assert.equal(lists, reads)
      assert.equal(answer.kind, "ready")
      if (final) assert.deepEqual(answer.props.missingIdentity, { kind: "conversation", id: saved.id })
      else assert.equal(answer.props.selected?.selectedConversationId, saved.id)
      if (!status) first.resolve(savedTranscript())
    }
  })
}

test("leaving a selection during backoff cancels its pending confirmation", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const controller = new AbortController()
  let calls = 0, checks = 0
  const waiting = Promise.withResolvers<AbortSignal>()
  const pending = recoverStudioRead(async signal => {
    calls++
    waiting.resolve(signal)
    throw new Error("missing selection")
  }, {
    signal: controller.signal, shouldRetry: () => true,
    stopBeforeRetry: () => () => { checks++; return true },
  })
  const signal = await waiting.promise
  await setImmediate()
  assert.equal(signal.aborted, false)
  controller.abort()
  await assert.rejects(pending, { name: "AbortError" })
  t.mock.timers.tick(1000)
  assert.equal(signal.aborted, true)
  assert.equal(calls, 1)
  assert.equal(checks, 0)
})
