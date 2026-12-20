import assert from "node:assert/strict"
import test from "node:test"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import ts from "typescript"
import { HookFixture, deferred } from "../_helpers/codevalancheSettingsOwnershipHarness.mts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
registerRepositoryImportResolution()
const { restoreCodevalancheAgentStudioRun } = await import("../../lib/agent/codevalancheAgentStudioClient.ts")
const { buildCodevalancheAgentRunEventsPage } = await import("../../lib/agent/codevalancheAgentRunEventsPage.ts")
const { replayCodevalancheAgentRunState } = await import("../../lib/agent/codevalancheAgentRunStateReducer.ts")
const { createCodevalancheAgentStudioRunEventLedger } = await import("../../lib/agent/codevalancheAgentStudioRunLedger.ts")

function fixture(terminal = false) {
  const runId = "opening-run"
  const event = (seq: number, kind: string, payload: unknown) => ({ v: 1, runId, seq, ts: "2026-11-13T00:00:00Z", kind, payloadV: 1, payload })
  const events: any[] = [event(1, "run.started", { actor: { id: "owner", kind: "local_user" }, workspace: { id: "ws", rootRef: "local:C:/fixture", conversationId: "worker" }, engine: { selectedModelId: "claude-code:haiku", source: "manual" }, goal: null, permissionMode: "ask", permissionSnapshot: [], fullAccessAuthority: null, retryOfRunId: null, parentRunId: null, correlationId: "opening" })]
  const tool = { toolCallId: "native", capabilityId: "external_agent.run", providerId: "external-agent" }
  events.push(event(2, "tool.requested", { ...tool, input: { prompt: "Inspect the project" }, cancelPolicy: "boundary_only" }), event(3, "tool.started", tool))
  for (let seq = 4; seq <= 14080; seq++) events.push(event(seq, "tool.stdout", { ...tool, chunk: `progress ${seq}\n` }))
  if (terminal) events.push(event(14081, "tool.resolved", { ...tool, output: { assistantMessage: "Final facts", exitCode: 0 } }), event(14082, "run.finished", { reason: "completed" }))
  const state = replayCodevalancheAgentRunState(events)
  const requests: { url: string; signal?: AbortSignal }[] = []
  let release!: () => void
  let holdPage!: () => void
  const held = new Promise<void>(resolve => { holdPage = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const fetchImpl: any = async (raw: string, init: RequestInit = {}) => {
    const url = new URL(raw, "http://fixture")
    requests.push({ url: url.pathname + url.search, signal: init.signal as AbortSignal })
    const afterSeq = Number(url.searchParams.get("afterSeq") || 0)
    if (url.searchParams.has("pageVersion")) {
      if (afterSeq === 128) { holdPage(); await gate }
      const read = buildCodevalancheAgentRunEventsPage({ runId, events, afterSeq, pageSize: 128 })
      assert.equal(read.ok, true)
      const page = (read as any).page
      return Response.json({ ok: true, runId, page, ...(page.complete ? { state } : {}) })
    }
    return Response.json({ ok: true, runId, state, events: events.filter(event => event.seq > afterSeq) })
  }
  return { runId, events, state, requests, release, fetchImpl, held }
}

test("opening 14k events publishes verified live state and contiguous progress before page two, then reaches the head once", async () => {
  const f = fixture(), ledger = createCodevalancheAgentStudioRunEventLedger(f.runId), progress: number[] = [], snapshots: any[] = []
  const pending = restoreCodevalancheAgentStudioRun({ runId: f.runId, fetchImpl: f.fetchImpl, pageEvents: {}, ledger,
    expectedScope: { workspaceId: "ws", conversationId: "worker" }, onSnapshot: p => snapshots.push(p), onNewEvents: events => progress.push(...events.map(e => e.seq)) } as any)
  await f.held
  assert.equal(snapshots.length, 1, "actual current state must arrive before the remaining 109 pages")
  assert.equal(snapshots[0].status, "running_external_agent")
  assert.equal(snapshots[0].assistantMessage, null)
  assert.deepEqual(progress, Array.from({ length: 128 }, (_, i) => i + 1))
  assert.equal(f.requests.filter(r => !r.url.includes("pageVersion")).length, 1)
  assert.match(f.requests.find(r => !r.url.includes("pageVersion"))!.url, /afterSeq=14080$/)
  f.release()
  const result = await pending
  assert.equal(result.ok, true)
  assert.equal(ledger.events.length, 14080)
  assert.deepEqual(progress, Array.from({ length: 14080 }, (_, i) => i + 1))
  assert.equal(f.requests.filter(r => r.url.includes("pageVersion")).length, 110)
})

test("a superseded held page is aborted and cannot append, publish, request another page, or fall back to a whole read", async () => {
  const f = fixture(), ledger = createCodevalancheAgentStudioRunEventLedger(f.runId), controller = new AbortController(), progress: number[] = []
  const pending = restoreCodevalancheAgentStudioRun({ runId: f.runId, fetchImpl: f.fetchImpl, pageEvents: {}, ledger, signal: controller.signal,
    isCurrent: () => !controller.signal.aborted, expectedScope: { workspaceId: "ws", conversationId: "worker" }, onNewEvents: events => progress.push(...events.map(e => e.seq)) } as any)
  await f.held
  const count = f.requests.length
  controller.abort(); f.release()
  const result = await pending
  assert.equal(result.restoreState, "superseded")
  assert.equal(f.requests.at(-1)!.signal?.aborted, true)
  assert.equal(f.requests.length, count)
  assert.equal(ledger.events.length, 128)
  assert.equal(progress.length, 128)
})

test("terminal state at open does not publish a false running snapshot or complete before the contiguous head", async () => {
  const f = fixture(true), snapshots: any[] = [], progress: number[] = []
  let settled = false
  const pending = restoreCodevalancheAgentStudioRun({ runId: f.runId, fetchImpl: f.fetchImpl, pageEvents: {}, expectedScope: { workspaceId: "ws", conversationId: "worker" },
    onSnapshot: p => snapshots.push(p), onNewEvents: events => progress.push(...events.map(e => e.seq)) } as any).then(result => { settled = true; return result })
  await f.held
  assert.equal(settled, false)
  assert.equal(snapshots.length, 0)
  assert.equal(progress.length, 128)
  f.release()
  assert.equal((await pending).projection.status, "finished")
  assert.equal(progress.length, f.events.length)
})

test("another workspace cannot publish progress or state and a refused page never triggers a whole read", async () => {
  const f = fixture(), effects: any[] = []
  f.release()
  const result = await restoreCodevalancheAgentStudioRun({ runId: f.runId, fetchImpl: f.fetchImpl, pageEvents: {}, expectedScope: { workspaceId: "other", conversationId: "worker" }, onSnapshot: p => effects.push(p), onNewEvents: events => effects.push(events) } as any)
  assert.equal(result.ok, false)
  assert.deepEqual(effects, [])
  assert.equal(f.requests.length, 1)
})

test("abandoning a large event detail aborts its transport and applies none of the incomplete event", async () => {
  const f = fixture(), controller = new AbortController(), ledger = createCodevalancheAgentStudioRunEventLedger(f.runId)
  const event = { ...f.events[3], seq: 2, payload: { ...f.events[3].payload, chunk: "x".repeat(400_000) } }
  const bytes = Buffer.from(JSON.stringify(event)), digest = createHash("sha256").update(bytes).digest("hex")
  const requests: { url: URL; signal?: AbortSignal }[] = []
  let holdDetail!: () => void, release!: () => void
  const held = new Promise<void>(resolve => { holdDetail = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const pending = restoreCodevalancheAgentStudioRun({ runId: f.runId, pageEvents: {}, ledger, signal: controller.signal,
    fetchImpl: async (raw: string, init: RequestInit = {}) => {
      const url = new URL(raw, "http://fixture"); requests.push({ url, signal: init.signal as AbortSignal })
      if (!url.pathname.endsWith("/detail")) {
        const read = buildCodevalancheAgentRunEventsPage({ runId: f.runId, events: [f.events[0], event] as any, afterSeq: 0, pageSize: 128 })
        return Response.json({ ok: true, runId: f.runId, page: (read as any).page, state: replayCodevalancheAgentRunState([f.events[0], event] as any) })
      }
      const offset = Number(url.searchParams.get("offset")), nextOffset = Math.min(bytes.length, offset + 100_000)
      if (offset > 0) { holdDetail(); await gate }
      return Response.json({ ok: true, runId: f.runId, detail: { v: 1, ref: { runId: f.runId, seq: 2 }, offset, nextOffset, totalBytes: bytes.length,
        complete: nextOffset === bytes.length, sha256: digest, encoding: "base64", chunk: bytes.subarray(offset, nextOffset).toString("base64") } })
    },
  } as any)
  await held
  controller.abort(); release()
  const result = await pending
  assert.equal(result.restoreState, "superseded")
  assert.equal(requests.length, 3)
  assert.equal(requests.at(-1)!.signal?.aborted, true)
  assert.deepEqual(ledger.events.map(event => event.seq), [1])
  // A later independent scope reads its own ledger; no abandoned event was
  // consumed on its behalf.
  const fresh = fixture(); fresh.release()
  const restored = await restoreCodevalancheAgentStudioRun({ runId: fresh.runId, fetchImpl: fresh.fetchImpl, pageEvents: {}, expectedScope: { workspaceId: "ws", conversationId: "worker" } })
  assert.equal(restored.ok, true)
})

test("a malformed bounded page is refused without an unbounded fallback or invented terminal verdict", async () => {
  let calls = 0
  const result = await restoreCodevalancheAgentStudioRun({ runId: "bad-page", pageEvents: {}, fetchImpl: async () => {
    calls++
    return Response.json({ ok: true, runId: "bad-page", page: { v: 1, afterSeq: 0, nextAfterSeq: 1, headSeq: 2, complete: false, events: [] } })
  } })
  assert.equal(calls, 1)
  assert.equal(result.ok, false)
  assert.equal(result.restoreState, "reconnecting")
  assert.notEqual(result.projection.status, "failed")
})

test("switching conversations aborts the discovered turn's events read and discards a late answer", async t => {
  const { requestCodevalancheRoute, CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS } = await import("../../lib/client-runtime/codevalancheRouteRequest.ts")
  const { codevalancheRoutePath } = await import("../../lib/generated/contracts/workspace-routes/index.ts")
  const { agentMessageRoutes } = await import("../../lib/generated/contracts/agent-message/index.ts")
  t.mock.timers.enable({ apis: ["setTimeout"] })

  const root = "app/studio/_components/containers/"
  const discovery = new HookFixture().load(`${root}useAgentChatHarnessTurnDiscovery.ts`, [
    "useAgentChatHarnessTurnDiscovery", "planAgentChatHarnessTurnAnswer", "readAgentChatHarnessTurnAnswer",
    "readAgentChatHarnessTurnDroppedWork", "AGENT_CHAT_DROPPED_WORK_REASONS", "AGENT_CHAT_HARNESS_TURN_POLL_MS",
    "AGENT_CHAT_HARNESS_TURN_STARTUP_RETRIES", "AGENT_CHAT_HARNESS_TURN_RETRY_MS",
  ], { requestCodevalancheRoute, CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRoutePath })
  t.after(() => discovery.unmount())

  const file = `${root}useAgentChatRunObservation.ts`
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true)
  const observer = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "useAgentChatRunObservation")
  assert.ok(observer && ts.isFunctionDeclaration(observer))
  const declaration = observer.body?.statements.find(node => ts.isVariableStatement(node)
    && node.declarationList.declarations.some(entry => entry.name.getText(source) === "droppedBackgroundWork"))
  assert.ok(declaration, "test the production discovery-to-observation wiring")
  const wiring = ts.transpileModule(declaration.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText

  const oldEvents = agentMessageRoutes["runs.events"].path("old-run")
  const newEvents = agentMessageRoutes["runs.events"].path("new-run")
  const oldDiscovery = codevalancheRoutePath("/api/codevalanche/workspaces/:param/conversations/:param/harness-turn", "ws", "old")
  const newDiscovery = codevalancheRoutePath("/api/codevalanche/workspaces/:param/conversations/:param/harness-turn", "ws", "new")
  const held = deferred<Response>()
  const requests: { url: string; signal?: AbortSignal | null; method: string }[] = []
  const response = (conversationId: string, runId: string) => {
    const events: CodevalancheAgentEvent[] = [{ v: 1, runId, seq: 1, ts: "2026-11-13T00:00:00Z", kind: "run.started", payloadV: 1,
      payload: { actor: { id: "fixture", kind: "local_user" }, workspace: { id: "ws", rootRef: "local:C:/fixture", conversationId }, permissionSnapshot: [] } }]
    return Response.json({ ok: true, runId, state: replayCodevalancheAgentRunState(events), events })
  }
  t.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) => {
    requests.push({ url, signal: init?.signal, method: init?.method ?? "GET" })
    if (url === oldEvents) return held.promise // Intentionally fails to cooperate with abort.
    if (url === newEvents) return Promise.resolve(response("new", "new-run"))
    assert.ok(url === oldDiscovery || url === newDiscovery, `unexpected request ${url}`)
    return Promise.resolve(Response.json({ ok: true, kept: true, running: true, runId: url === oldDiscovery ? "old-run" : "new-run" }))
  })

  const activeConversationKeyRef = { current: "ws:old" }
  const writes: [conversationKey: string, runId: string][] = []
  const publications: [conversationKey: string, runId: string | null][] = []
  const openConversation = (conversationId: string, isRunning = false) => {
    activeConversationKeyRef.current = `ws:${conversationId}`
    const bindings = {
      input: { selectedWorkspace: { id: "ws", rootDir: "C:/fixture" }, conversationId },
      activeConversationKey: activeConversationKeyRef.current, activeConversationKeyRef,
      agentChatRunActivity: { isRunning }, desktopAgentProjection: null,
      useAgentChatHarnessTurnDiscovery: (props: unknown) => discovery.render(props),
      resolveCodevalancheDesktopStudioWorkspaceRoot: () => "C:/fixture",
      captureModelAuthorityTicket: () => ({ modelAuthorityIdentity: "fixture-authority" }),
      isModelAuthorityTicketCurrent: () => true,
      restoreCodevalancheAgentStudioRun,
      writeStoredDesktopAgentRunId: (workspace: string, conversation: string, _root: string, runId: string) => writes.push([`${workspace}:${conversation}`, runId]),
      setDesktopAgentProjectionForConversation: (key: string, projection: { runId: string | null }) => publications.push([key, projection.runId]),
      isAgentChatRunHydrationTerminalStatus: () => false,
      readCodevalancheAgentStudioLifecycleStatus: (projection: { status: string }) => projection.status,
    }
    new Function(...Object.keys(bindings), wiring)(...Object.values(bindings))
  }

  openConversation("old")
  await new Promise(resolve => setImmediate(resolve))
  const heldRead = requests.find(request => request.url === oldEvents)
  assert.ok(heldRead?.signal)
  assert.equal(heldRead.signal.aborted, false)

  openConversation("new")
  assert.equal(heldRead.signal.aborted, true, "the old events request must end on conversation change")
  held.resolve(response("old", "old-run"))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(writes, [["ws:new", "new-run"]])
  assert.deepEqual(publications, [["ws:new", "new-run"]])
  openConversation("new", true)
  t.mock.timers.tick(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(requests.map(({ url, method }) => [method, url]),
    [oldDiscovery, oldEvents, newDiscovery, newEvents].map(url => ["GET", url]))
})
