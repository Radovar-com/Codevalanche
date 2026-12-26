import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { registerHooks } from "node:module"
import test from "node:test"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentWireTypes.ts"
import type { CodevalancheRunningWorkItem } from "../../lib/agent/codevalancheAgentRunningWork.ts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

// From the engine's notice to the desktop notification, on a virtual clock. The person is often
// away when a run asks or ends, so a hidden window may never be slower than a visible one, and
// fewer reads may never mean a later notification. Every limit below is what the app does today.
// Real: observation, serial read, live attachment, notification client, follow, delivery.
// Replaced: React, the network and the transport of the running-work list.
type Row = Partial<CodevalancheRunningWorkItem>
type Engine = typeof import("../../app/studio/_components/codevalancheStudioEngineState.ts")
const probe = { react: null as unknown as Record<string, unknown>, client: null as unknown, read: null as unknown, observe: null as unknown,
  engine: null as unknown as Engine, lists: new Set<(snapshot: unknown) => void>() }
Object.assign(globalThis, { noticeProbe: probe })
const replaced: Record<string, string> = {
  react: ["useState", "useRef", "useMemo", "useEffect", "useCallback", "useSyncExternalStore"]
    .map(name => `export const ${name} = (...input) => noticeProbe.react.${name}(...input)`).join("\n"),
  "agentChatWatchedRunWiring.ts": `export const readAgentChatWatchedRun = input => noticeProbe.read(input)
    export const observeAgentChatWatchedRun = () => noticeProbe.observe
    export const resetAgentChatWatchedRunTelemetry = () => {}`,
  "stateNotificationClient.ts": "export const getStateNotificationClient = () => noticeProbe.client",
  "useAgentChatHarnessTurnDiscovery.ts": "export const useAgentChatHarnessTurnDiscovery = () => null",
  "useCodevalancheRunningWork.ts": `export const runningWorkStreamEnabled = true
    export const readCurrentRunningWorkSnapshot = () => noticeProbe.engine.readStudioEngineRunningWork()
    export const subscribeCodevalancheRunningWork = notify => { noticeProbe.lists.add(notify); notify(readCurrentRunningWorkSnapshot()); return () => noticeProbe.lists.delete(notify) }
    export const subscribeCodevalancheRunningWorkAnswers = () => () => {}`,
}
const readers = /\/(?:useAgentChatRunObservation|useAgentChatAutomationRunFollow|agentChatContainerHelpers|codevalancheObservedRunningWork|codevalancheSubagentTranscriptStore|runningWorkResultNotifications)\.ts$/u
registerRepositoryImportResolution()
registerHooks({ resolve(specifier, context, next) {
  const name = specifier.split("/").at(-1)!
  const source = readers.test(context.parentURL ?? "") ? replaced[name] ?? replaced[name + ".ts"] : undefined
  return source ? { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true } : next(specifier, context)
} })

/** One mounted component: enough of React for hooks that keep refs and rerun effects by their inputs. */
function mount(component: (draw: () => void) => void) {
  const slots: { value?: unknown; deps?: readonly unknown[]; cleanup?: () => void }[] = []
  let at = 0, dirty = false, drawing = false, effects: (() => void)[] = []
  const slot = (make: () => object) => (slots[at++] ??= make())
  const same = (a?: readonly unknown[], b?: readonly unknown[]) => !!a && !!b && a.every((value, i) => Object.is(value, b[i]))
  const useMemo = (build: () => unknown, deps: readonly unknown[]) => {
    const own = slot(() => ({})) as typeof slots[number]
    if (!same(own.deps, deps)) Object.assign(own, { deps, value: build() })
    return own.value
  }
  probe.react = {
    useMemo, useCallback: (fn: unknown, deps: readonly unknown[]) => useMemo(() => fn, deps),
    useRef: (current: unknown) => slot(() => ({ current })),
    useState: (initial: unknown) => {
      const own = slot(() => ({ value: typeof initial === "function" ? initial() : initial })) as typeof slots[number]
      return [own.value, (next: unknown) => { own.value = typeof next === "function" ? next(own.value) : next; draw() }]
    },
    useEffect: (effect: () => (() => void) | undefined, deps?: readonly unknown[]) => {
      const own = slot(() => ({})) as typeof slots[number]
      if (same(own.deps, deps)) return
      own.deps = deps
      effects.push(() => { own.cleanup?.(); own.cleanup = effect() })
    },
  }
  function draw() {
    dirty = true
    if (drawing) return
    drawing = true
    while (dirty) { dirty = false; at = 0; component(draw); for (const run of effects.splice(0)) run() }
    drawing = false
  }
  draw()
  return { draw, unmount: () => { for (const { cleanup } of slots) cleanup?.() } }
}

const WORKSPACE = { id: "project", name: "Synthetic", rootDir: "C:/fixture" }
async function setup(t: test.TestContext, visibilityState: "visible" | "hidden") {
  const closing: (() => void)[] = []
  t.after(() => { for (const close of closing) close() }) // Before the page itself goes.
  const engine = probe.engine = await import("../../app/studio/_components/codevalancheStudioEngineState.ts")
  const session = await import("../../lib/codevalanche/session/codevalancheSessionStore.ts")
  const { notificationSessionScope } = await import("../../lib/desktop/notifications/notificationStateRead.ts")
  const { createStateNotificationClient } = await import("../../lib/desktop/notifications/stateNotificationClient.ts")
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  let now = 0
  t.mock.method(performance, "now", () => now)
  const sent: { event: string; at: number }[] = []
  const storage = { getItem: () => null, setItem() {}, removeItem() {} }
  const page = Object.assign(new EventTarget(), { visibilityState })
  const window = Object.assign(new EventTarget(), { localStorage: storage, sessionStorage: storage, location: { search: "", href: "http://studio.test/", pathname: "/" },
    setTimeout: (run: () => void, ms: number) => setTimeout(run, ms), clearTimeout: (timer: NodeJS.Timeout) => clearTimeout(timer) })
  for (const [name, value] of Object.entries({ window, document: page, codevalancheDesktop: { enabled: true, notifications: {
    publish: async ({ event }: Record<string, string>) => { sent.push({ event: event!, at: now }); return { ok: true } } } } })) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, value })
    t.after(() => saved ? void Object.defineProperty(globalThis, name, saved) : void Reflect.deleteProperty(globalThis, name))
  }
  const children: { value: unknown[] } = { value: [] }
  t.mock.method(globalThis, "fetch", async (path: string) => String(path).includes("subagents=summary")
    ? Response.json({ ok: true, subagents: children.value })
    : Response.json({ ok: true, session: { tenantId: "tenant", userId: t.name } }))
  await session.refreshCodevalancheSession()
  t.after(() => { session.resetCodevalancheSessionStoreForTesting(); engine.readStudioEngineRunningWork() })
  type Wire = { message(data: string): void; error(): void }
  let wire: Wire | null = null, refused = false, sequence = 0, seq = 0
  const say = (type: string, sources: string[]) => wire?.message(JSON.stringify({ type, epoch: "engine", sequence: sequence++, sources }))
  probe.client = createStateNotificationClient({ enabled: true, connect: handlers => {
    queueMicrotask(() => {
      if (refused) return handlers.error()
      wire = handlers
      say("ready", [])
    })
    return () => { if (wire === handlers) wire = null }
  } })
  // The real digest runs on another thread, off this clock.
  t.mock.method(crypto.subtle, "digest", async (_: string, bytes: Uint8Array) => new Uint8Array(createHash("sha256").update(bytes).digest()).buffer)
  // Promises (a response body) finish between two steps of the clock.
  const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)) }
  await settle()
  return {
    closing, engine, sent, children, settle,
    notice: () => say("change", ["unread", "running", "automations"]),
    list(...items: Row[]) {
      engine.publishStudioEngineRunningWork({ ...engine.EMPTY_STUDIO_RUNNING_WORK, loaded: true, sessionScope: notificationSessionScope(),
        cursor: { epoch: "engine", seq: ++seq }, items: items as CodevalancheRunningWorkItem[] })
      for (const notify of [...probe.lists]) notify(engine.readStudioEngineRunningWork())
    },
    /** The notice stream stays open and says nothing more; only a new connection speaks. */
    muteNotices() { wire = null },
    /** The engine is gone, or back. */
    refuseNotices(value: boolean) { refused = value; if (value) wire?.error() },
    /** The PC slept: the clock moved on, no timer ran. */
    sleepPc(ms: number) { now += ms },
    /** Virtual milliseconds from now until `done`, or a failure at the limit. */
    async until(done: () => boolean, limitMs = 60_000) {
      const from = now
      await settle()
      while (!done() && now - from < limitMs) await this.pass(100)
      assert.ok(done(), "it arrived")
      return now - from
    },
    async untilNotified() {
      const from = now
      await this.until(() => sent.length > 0)
      assert.equal(sent.length, 1, "exactly one notification")
      return sent[0]!.at - from
    },
    async pass(ms: number) {
      for (const end = now + ms; now < end;) {
        now += 100
        t.mock.timers.tick(100)
        if (now % 5_000 === 0) say("heartbeat", [])
        await settle()
      }
    },
  }
}

type Projection = { runId: string; status: string; pendingApproval?: { approvalId: string } }
/** The open conversation, showing a run this window did not start (or picked up again). */
async function openWatchedRun(t: test.TestContext, visibility: "visible" | "hidden", attachment: "live" | "refused") {
  const live = attachment === "live"
  const page = await setup(t, visibility)
  const { useAgentChatRunObservation } = await import("../../app/studio/_components/containers/useAgentChatRunObservation.ts")
  const { observeCodevalancheAgentRunStream } = await import("../../lib/agent/codevalancheAgentProtocolStreamClient.ts")
  const { useAgentChatApprovalNotification } = await import("../../app/studio/_components/containers/agentChatContainerHelpers.ts")
  let engineState: Projection = { runId: "run", status: "running" }, shown: Projection | null = null, reads = 0
  let gone = false, lastSeq = 0
  let stream = null as ReadableStreamDefaultController<Uint8Array> | null
  // The attachment is the real reader over a response body this test writes, or stops writing.
  const frame = (event: string, data: object) => stream?.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
  const hear = (kind: string) => frame("agent_event", { v: 1, runId: "run", seq: ++lastSeq, ts: "2026-12-22T00:00:00.000Z", kind, payloadV: 1, payload: {} })
  probe.read = async () => {
    reads++
    return gone ? { ok: false, projection: shown, restoreState: "unavailable" } : { ok: true, projection: { ...engineState }, nativeRunStatus: engineState.status }
  }
  probe.observe = (afterSeq: number, onEvent: (event: CodevalancheAgentEvent) => void, signal: AbortSignal) => observeCodevalancheAgentRunStream("run", { afterSeq, onEvent, signal,
    fetchImpl: (async () => !live || gone ? new Response(null, { status: 503 })
      : new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller }, cancel() { stream = null } }))) as NonNullable<Parameters<typeof observeCodevalancheAgentRunStream>[1]["fetchImpl"]> })
  const refs = { key: { current: "key" }, telemetry: { current: new Map() }, claims: { current: new Map() } }
  const history: never[] = [], idle = () => {}, ticket = {}
  const view = mount(draw => {
    useAgentChatRunObservation({
      input: { selectedWorkspace: WORKSPACE, conversationId: "chat", conversation: null }, activeConversationKey: "key", activeConversationKeyRef: refs.key,
      modelAuthorityEpoch: "owner", modelAuthorityIdentity: "owner", captureModelAuthorityTicket: () => ticket, isModelAuthorityTicketCurrent: () => true,
      requestSettledRunRefresh: idle, chat: { isRunningAgent: false, selectedChatModelId: null, localEntries: history }, agentChatRunActivity: { isRunning: true },
      activeStudioRunRegistry: { getServerRunId: () => null, isActive: () => false }, harnessTelemetryByConversationRef: refs.telemetry,
      getConversationChatState: () => ({ localEntries: history }), dispatchChatActionForConversation: idle, handleCodevalancheDesktopProtocolStreamEvent: idle,
      getActiveRunContext: () => ({ conversationKey: "key" }), queueClaimLedgerRef: refs.claims, reportRunOutcome: async () => {},
      desktopAgentProjection: shown, readDesktopAgentProjection: () => shown, desktopAgentRunHistory: history, refreshDesktopAgentRunHistory: async () => {},
      setDesktopAgentProjection: (next: Projection | null) => { shown = next; draw() }, setDesktopAgentProjectionForConversation: idle,
    } as unknown as Parameters<typeof useAgentChatRunObservation>[0])
    useAgentChatApprovalNotification(shown, WORKSPACE, "chat")
  })
  page.closing.push(view.unmount)
  await page.settle()
  // The open found no run of its own; this one starts now, from the queue or another window.
  shown = engineState
  view.draw()
  await page.settle()
  if (live) { assert.ok(stream, "the run is attached live"); hear("run.started") }
  // Away from every timer's own tick, so a timer cannot pass for the notice.
  await page.pass(1_300)
  assert.ok(reads > 0)
  assert.equal(page.sent.length, 0)
  return { ...page, hear, isAttached: () => stream !== null,
    /** The engine records it; which wire carries it is each test's to say. */
    record(change: "asks permission" | "finishes") {
      engineState = change === "finishes" ? { runId: "run", status: "finished" } : { runId: "run", status: "waiting_approval", pendingApproval: { approvalId: "ask" } }
    },
    arrives: (change: "asks permission" | "finishes") => change === "finishes" ? page.until(() => shown?.status === "finished") : page.untilNotified(),
    beatHead: () => frame("heartbeat", { runId: "run", ts: "2026-12-22T00:00:00.000Z", startedAt: null, elapsedMs: null, headSeq: lastSeq + 1 }),
    restart(state: "gone" | "back") {
      gone = state === "gone"
      page.refuseNotices(gone)
      if (gone) { const ended = stream; stream = null; ended?.close() }
    },
  }
}

for (const visibility of ["visible", "hidden"] as const) {
  const measured = (t: test.TestContext, ms: number, limitMs: number) => {
    t.diagnostic(`${ms} ms`)
    assert.ok(ms <= limitMs, `${ms} ms, today at most ${limitMs}`)
  }

  test(`${visibility}: a permission question of the open run, heard live, notifies at once`, async t => {
    const run = await openWatchedRun(t, visibility, "live")
    run.record("asks permission")
    run.hear("approval.requested")
    measured(t, await run.untilNotified(), 0)
    assert.equal(run.sent[0]!.event, "approval")
  })

  test(`${visibility}: the same question with the live attachment down notifies at the engine's notice`, async t => {
    const run = await openWatchedRun(t, visibility, "refused")
    run.record("asks permission")
    run.notice()
    measured(t, await run.untilNotified(), 0)
  })

  test(`${visibility}: the same question with neither live event nor notice is found by the safety read`, async t => {
    const run = await openWatchedRun(t, visibility, "refused")
    run.record("asks permission")
    measured(t, await run.untilNotified(), 5_000)
  })

  test(`${visibility}: a finished run is announced after the delivery window alone`, async t => {
    const page = await setup(t, visibility)
    const { notifyCodevalancheDesktopRunCompleted: finish } = await import("../../app/studio/_components/containers/agentChatContainerHelpers.ts")
    void finish({ workspaceId: "project", conversationId: "chat", providerTaskId: "run", workspaceName: "Synthetic" })
    measured(t, await page.untilNotified(), 400)
    assert.equal(page.sent[0]!.event, "finished")
  })

  test(`${visibility}: a run whose stream closed early is found finished by the follow`, async t => {
    const page = await setup(t, visibility)
    const { notifyCodevalancheDesktopRunCompleted: finish } = await import("../../app/studio/_components/containers/agentChatContainerHelpers.ts")
    const { followAgentChatDesktopRunToTerminal } = await import("../../app/studio/_components/containers/agentChatDesktopRunFollow.ts")
    let status = "running"
    void followAgentChatDesktopRunToTerminal({
      runId: "run", isCurrent: () => true,
      restore: async runId => ({ ok: true, projection: { runId, status } }) as Awaited<ReturnType<Parameters<typeof followAgentChatDesktopRunToTerminal>[0]["restore"]>>,
      onTerminal: () => { void finish({ workspaceId: "project", conversationId: "chat", providerTaskId: "run", workspaceName: "Synthetic" }) },
    })
    await page.pass(10_100) // Just after its second read.
    status = "finished"
    page.notice()
    measured(t, await page.untilNotified(), 5_400)
  })

  test(`${visibility}: the last background helper is read within one interval of the engine's notice`, async t => {
    const page = await setup(t, visibility)
    const { notifyCodevalancheDesktopRunCompleted: finish } = await import("../../app/studio/_components/containers/agentChatContainerHelpers.ts")
    const helper = (status: string) => ({ childId: "helper", status, parentChildId: null, source: "codex", label: "Helper", role: null, startedAt: null,
      endedAt: null, durationMs: null, tokens: null, tokensEstimated: false, toolUses: 0, model: null })
    const row = (lastSeq: number): Row => ({ workspaceId: "project", conversationId: "chat", runId: "run", liveness: "live", activeChildCount: 1, childCount: 1, lastSeq })
    page.children.value = [helper("working")]
    page.list(row(1))
    void finish({ workspaceId: "project", conversationId: "chat", providerTaskId: "run", workspaceName: "Synthetic" })
    await page.pass(600)
    page.list(row(2))
    await page.pass(5_100)
    assert.equal(page.sent.length, 0, "the helper is still working")
    page.children.value = [helper("finished")]
    page.list()
    measured(t, await page.untilNotified(), 5_000)
    assert.equal(page.sent[0]!.event, "finished")
  })

  // An attachment that is open and says nothing cannot be told from a quiet run. Neither a question
  // nor the end of the run may wait for it. The end of a run that is only watched sends no desktop
  // notification today, so its moment is the one the conversation shows it.
  for (const change of ["asks permission", "finishes"] as const) {
    test(`${visibility}: open but silent attachment, the run ${change}: read at the engine's notice`, async t => {
      const run = await openWatchedRun(t, visibility, "live")
      run.hear("evidence.added")
      await run.settle()
      run.record(change)
      run.notice()
      measured(t, await run.arrives(change), 0)
      assert.ok(run.isAttached(), "the silent attachment still looks open")
    })

    test(`${visibility}: open attachment that only beats, the run ${change}: read at the engine's notice`, async t => {
      const run = await openWatchedRun(t, visibility, "live")
      run.beatHead()
      await run.settle()
      run.record(change)
      run.notice()
      measured(t, await run.arrives(change), 0)
    })

    test(`${visibility}: attachment and notices both open but silent, the run ${change}: found by the safety read`, async t => {
      const run = await openWatchedRun(t, visibility, "live")
      run.hear("evidence.added")
      await run.settle()
      run.muteNotices()
      run.record(change)
      measured(t, await run.arrives(change), 5_000)
      assert.ok(run.isAttached(), "the silent attachment still looks open")
    })

    test(`${visibility}: the PC slept, both connections died unseen, the run ${change}: found after waking`, async t => {
      const run = await openWatchedRun(t, visibility, "live")
      run.hear("evidence.added")
      await run.settle()
      run.muteNotices()
      run.record(change)
      run.sleepPc(3_600_000)
      measured(t, await run.arrives(change), 5_000)
      assert.ok(run.isAttached(), "the silent attachment still looks open")
    })

    for (const [away, limitMs] of [[3_000, 800], [30_000, 5_800]] as const) {
      test(`${visibility}: the engine was away ${away / 1000} s, the run ${change}: found once it is back`, async t => {
        const run = await openWatchedRun(t, visibility, "live")
        run.restart("gone")
        await run.pass(away)
        assert.equal(run.sent.length, 0)
        run.record(change)
        run.restart("back")
        measured(t, await run.arrives(change), limitMs)
      })
    }
  }
}
