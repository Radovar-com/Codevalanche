// Regression H-Z05-01. Three layers against actual production modules.
// The functions, paging hooks, reducer, and transcript projection run unmodified:
//  A. the pure function with REALISTIC payloads (the studio document carries the NEWEST 80 entries,
//     workspaceConversationEntryBound.ts), not the hunter's 1-entry payload;
//  B. the REAL hooks useStudioConversationResourceOwner + useStudioConversationHistory, transpiled
//     with the repo's own TypeScript and driven by a minimal hook runtime (react and
//     next/navigation are the only stand-ins; fetch answers like the conversation route);
//  C. what the chat panel renders: the real reducer (40-entry local cap, studioChatSlice.ts) and the
//     real projection (projectCodevalancheStudioConversationReadModel) over the hook's output.
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import ts from "typescript"

const WT = new URL("../../", import.meta.url).href
const productResource = await import(`${WT}app/studio/_components/containers/studioConversationResource.ts`)

const conversationTypes = await import(`${WT}lib/codevalanche/workspace/workspaceConversationTypes.ts`)
// The hooks' failure sentences come from the Studio bundle (live register #84): the real translator.
const studioLocalization = await import(`${WT}lib/localization/codevalancheStudioLocalization.ts`)
// #155 (b): a refused read throws the one Studio request error (the reader's sentence, the code kept apart).
const studioFailureMessage = await import(`${WT}app/studio/_components/codevalancheStudioFailureMessage.ts`)
const { reduceStudioChat, createInitialStudioChatState } = await import(`${WT}app/studio/_state/studioChatSlice.ts`)
const { projectCodevalancheStudioConversationReadModel } = await import(`${WT}app/studio/_components/containers/codevalancheStudioConversationProjection.ts`)

// ---------------------------------------------------------------------------------------------
// Fixtures shaped like the server: entries oldest-first, `message:` ids, run ids in relatedId.
// ---------------------------------------------------------------------------------------------
type Entry = { id: string; kind: "user" | "agent"; title: string; body: string; createdAt: string; relatedId: string; status?: string }
const T0 = Date.UTC(2026, 9, 1, 8, 0, 0)
function turn(run: string, index: number, answer = `answer of ${run}`): Entry[] {
  const at = (offset: number) => new Date(T0 + (index * 2 + offset) * 1000).toISOString()
  return [
    { id: `message:${run}-user`, kind: "user", title: "You", body: `prompt of ${run}`, createdAt: at(0), relatedId: run },
    { id: `message:${run}-agent`, kind: "agent", title: "Assistant", body: answer, createdAt: at(1), relatedId: run, status: "success" },
  ]
}
function thread(turns: number, prefix = "run"): Entry[] {
  const out: Entry[] = []
  for (let i = 0; i < turns; i++) out.push(...turn(`${prefix}-${String(i).padStart(3, "0")}`, i))
  return out
}
const BOUND = 80
function documentFor(conversationId: string, entries: Entry[], revision: string) {
  return {
    workspace: { id: "ws", name: "WS", rootDir: "C:/ws" },
    selectedConversationId: conversationId,
    selectedConversationArchived: false,
    selectedPathRequested: false,
    conversationReport: { entries: entries.slice(-BOUND), entryTotal: entries.length, entriesTruncated: entries.length > BOUND },
    agentLoopHistory: [], sourceDecisionDiagnostics: [], startProvenance: null,
    conversationSummaries: [{ id: conversationId, title: conversationId, updatedAt: revision, lastActivityOrder: entries.length, lastRunId: entries.at(-1)?.relatedId ?? null, archived: false }],
  }
}
function completionOf(conversationId: string, entries: Entry[]) {
  return { workspaceId: "ws", conversationId, slice: { selectedConversationId: conversationId, selectedConversationArchived: false,
    conversationReport: { entries: [...entries], entryTotal: entries.length, entriesTruncated: false }, agentLoopHistory: [], sourceDecisionDiagnostics: [], startProvenance: null } }
}
const ids = (payload: { conversationReport?: { entries?: Array<{ id: string }> } } | null) => (payload?.conversationReport?.entries ?? []).map((entry) => entry.id)

const variants = [["product", productResource]] as const

// ---------------------------------------------------------------------------------------------
// A. Pure function, realistic payloads
// ---------------------------------------------------------------------------------------------
for (const [variant, resource] of variants) {
  test(`[${variant}] A0 control: completion of an unchanged long thread shows the whole thread`, () => {
    const old = thread(100) // 200 entries
    const shown = resource.applyStudioConversationHistoryCompletion(documentFor("conv", old, "r0"), completionOf("conv", old))
    assert.equal(ids(shown).length, 200)
    assert.deepEqual(ids(shown), old.map((entry) => entry.id))
  })

  test(`[${variant}] A1 a turn appended after completion (bounded refresh) is shown`, () => {
    const old = thread(100)
    const fresh = [...old, ...turn("run-new", 100)]
    const shown = resource.applyStudioConversationHistoryCompletion(documentFor("conv", fresh, "r1"), completionOf("conv", old))
    const plan = productResource.planStudioConversationHistoryPage({ workspaceId: "ws", conversationId: "conv",
      entriesShown: ids(shown).length, entryTotal: shown?.conversationReport.entryTotal ?? null })
    console.log(`[VERIFY ${variant} A1] shown=${ids(shown).length} entryTotal=${shown?.conversationReport.entryTotal} newTurnShown=${ids(shown).includes("message:run-new-agent")} nextPagePlan=${plan ? "yes" : "none (loader idle)"}`)
    assert.ok(ids(shown).includes("message:run-new-user") && ids(shown).includes("message:run-new-agent"),
      "the turn the server now carries in its newest window must be on screen")
    assert.equal(shown?.conversationReport.entryTotal, 202, "the thread length must follow the server")
  })

  test(`[${variant}] A2 the hunter's case with a realistic payload: a body refreshed in place wins`, () => {
    const old = thread(100)
    const fresh = old.map((entry) => entry.id === "message:run-099-agent" ? { ...entry, body: "new canonical answer" } : entry)
    const shown = resource.applyStudioConversationHistoryCompletion(documentFor("conv", fresh, "r1"), completionOf("conv", old))
    assert.equal(shown?.conversationReport.entries.find((entry: Entry) => entry.id === "message:run-099-agent")?.body, "new canonical answer")
  })

  test(`[${variant}] A3 a turn the server no longer has (deleted inside the newest window) is gone`, () => {
    const old = thread(100)
    const fresh = old.filter((entry) => entry.relatedId !== "run-099")
    const shown = resource.applyStudioConversationHistoryCompletion(documentFor("conv", fresh, "r1"), completionOf("conv", old))
    assert.equal(ids(shown).includes("message:run-099-agent"), false)
  })

  test(`[${variant}] A4 the repo's own stated intent ("a completion never shortens what is already on screen") with a BOUNDED payload`, () => {
    // tests/chat/codevalanche-studio-transcript-history-reach.test.mts:168-176 states: "The thread grew while the
    // completion was in flight, which is what a live run does. Publishing the completion would drop the turns
    // that arrived since." Its fixture is an UNBOUNDED 2100-entry payload; the server sends the newest 80.
    const old = thread(1000) // 2000 entries
    const grown = [...old, ...thread(50, "live")].map((entry, index) => ({ ...entry, createdAt: new Date(T0 + index * 1000).toISOString() }))
    const shown = resource.applyStudioConversationHistoryCompletion(documentFor("conv", grown, "r2"), completionOf("conv", old))
    const arrivedSince = grown.slice(2000).map((entry) => entry.id)
    const missing = arrivedSince.filter((id) => !ids(shown).includes(id))
    const declaredShort = (shown?.conversationReport.entryTotal ?? 0) > ids(shown).length
    console.log(`[VERIFY ${variant} A4] bounded payload of 2100 (80 carried) + completion of 2000 -> shown ${ids(shown).length} (entryTotal ${shown?.conversationReport.entryTotal}), turns that arrived since and are missing: ${missing.length}/100, screen declares itself short: ${declaredShort}`)
    // No SILENT loss: a turn that arrived since is either on screen, or the screen still says it is
    // short (entryTotal > shown), which is what makes the pager read it.
    assert.ok(missing.length === 0 || declaredShort, "turns that arrived since were dropped while the screen claims to be complete")
  })
}

// ---------------------------------------------------------------------------------------------
// B. The real hooks
// ---------------------------------------------------------------------------------------------
type Slot = { value?: unknown; deps?: readonly unknown[]; current?: unknown; cleanup?: unknown; set?: unknown }
class HookRuntime {
  slots: Slot[] = []
  cursor = 0
  dirty = false
  effects: Array<() => void> = []
  last: any = null
  static active: HookRuntime | null = null
  same(a?: readonly unknown[], b?: readonly unknown[]) { return !!a && !!b && a.length === b.length && a.every((value, index) => Object.is(value, b[index])) }
  useState(initial: unknown) {
    const i = this.cursor++
    if (!this.slots[i]) this.slots[i] = { value: typeof initial === "function" ? (initial as () => unknown)() : initial }
    const slot = this.slots[i]!
    slot.set ??= (next: unknown) => {
      const value = typeof next === "function" ? (next as (previous: unknown) => unknown)(slot.value) : next
      if (!Object.is(value, slot.value)) { slot.value = value; this.dirty = true }
    }
    return [slot.value, slot.set]
  }
  useRef(initial: unknown) { const i = this.cursor++; if (!this.slots[i]) this.slots[i] = { current: initial }; return this.slots[i] }
  useMemo(factory: () => unknown, deps: readonly unknown[]) {
    const i = this.cursor++
    const slot = this.slots[i]
    if (slot && this.same(slot.deps, deps)) return slot.value
    const value = factory()
    this.slots[i] = { value, deps }
    return value
  }
  useCallback(fn: unknown, deps: readonly unknown[]) { return this.useMemo(() => fn, deps) }
  useEffect(effect: () => unknown, deps?: readonly unknown[]) {
    const i = this.cursor++
    const slot = this.slots[i]
    if (slot && deps && this.same(slot.deps, deps)) return
    const previousCleanup = slot?.cleanup
    const fresh: Slot = { deps }
    this.slots[i] = fresh
    this.effects.push(() => {
      if (typeof previousCleanup === "function") (previousCleanup as () => void)()
      fresh.cleanup = effect()
    })
  }
  render(hook: (props: unknown) => unknown, props: unknown) {
    for (let pass = 0; pass < 100; pass++) {
      HookRuntime.active = this
      this.cursor = 0
      this.dirty = false
      this.effects = []
      this.last = hook(props)
      const effects = this.effects
      this.effects = []
      for (const run of effects) run()
      if (!this.dirty) return this.last
    }
    throw new Error("render did not settle")
  }
}
const ReactShim = new Proxy({}, { get: (_target, name: string) => (...args: unknown[]) => (HookRuntime.active as any)[name](...args) })

// The conversation route, as far as the history pager uses it (route.ts slices with
// resolveWorkspaceConversationEntryPageWindow and ends a page right before `beforeEntryId`).
const server = { threads: new Map<string, Entry[]>(), revision: new Map<string, string>(), reads: [] as string[], inFlight: 0 }
async function fakeFetch(input: string) {
  const url = new URL(input, "http://127.0.0.1")
  const conversationId = url.searchParams.get("conversationId")!
  const all = server.threads.get(conversationId) ?? []
  const limit = Number(url.searchParams.get("limit") ?? 120)
  const anchor = url.searchParams.get("beforeEntryId")
  const anchorIndex = anchor ? all.findIndex((entry) => entry.id === anchor) : -1
  const end = anchorIndex >= 0 ? anchorIndex : all.length - Number(url.searchParams.get("before") ?? 0)
  const start = Math.max(0, end - limit)
  server.reads.push(`${conversationId}:${start}-${end}`)
  server.inFlight += 1
  const body = { ok: true, revision: server.revision.get(conversationId) ?? "", slice: { selectedConversationId: conversationId, selectedConversationArchived: false,
    conversationReport: { workspaceId: "ws", entries: all.slice(start, end), entryTotal: all.length, entriesTruncated: false }, agentLoopHistory: [], sourceDecisionDiagnostics: [], startProvenance: null } }
  return { ok: true, status: 200, json: async () => { server.inFlight -= 1; return body } }
}

async function loadHooks(resource: typeof productResource) {
  const compile = (source: string) => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  const evaluate = (code: string, modules: Record<string, unknown>) => {
    const module = { exports: {} as Record<string, unknown> }
    new Function("require", "module", "exports", code)((name: string) => {
      if (!(name in modules)) throw new Error(`unexpected import ${name}`)
      return modules[name]
    }, module, module.exports)
    return module.exports
  }
  const history = evaluate(compile(await readFile(new URL("app/studio/_components/containers/useStudioConversationHistory.ts", WT), "utf8")), {
    react: ReactShim, "./studioConversationResource.ts": resource,
    "../../../../lib/generated/contracts/workspace-routes/conversation-report.ts": await import("../../lib/generated/contracts/workspace-routes/conversation-report.ts"),
    "../boot/codevalancheStudioReadRecovery.ts": await import("../../app/studio/_components/boot/codevalancheStudioReadRecovery.ts"),
    "./studioContainerErrors.ts": await import(`${WT}app/studio/_components/containers/studioContainerErrors.ts`),
    "../../../../lib/localization/codevalancheStudioLocalization.ts": studioLocalization,
    // 28 Nov 2026 (Ș3): the screen asks through the door with a time limit; here it passes straight to this test's fetch.
    "../../../../lib/client-runtime/codevalancheRouteRequest.ts": { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS: 35_000, codevalancheRouteFetchWithin: () => (url: string, init?: RequestInit) => fetch(url, init), requestCodevalancheRoute: (url: string, init?: RequestInit) => fetch(url, init) },
  })
  const searchTarget = evaluate(compile(await readFile(new URL("app/studio/_components/transcript/useStudioTranscriptSearchTarget.ts", WT), "utf8")), {
    react: ReactShim,
    "./revealRequest.ts": await import("../../app/studio/_components/transcript/revealRequest.ts"),
  })
  const owner = evaluate(compile(await readFile(new URL("app/studio/_components/useStudioConversationResourceOwner.ts", WT), "utf8")), {
    react: ReactShim,
    "next/navigation": { useSearchParams: () => routeParams },
    "@/lib/client-runtime/codevalancheHeldAsks.ts": await import("../../lib/client-runtime/codevalancheHeldAsks.ts"),
    "@/lib/ui/browserTimer": { scheduleCancellableBrowserTimeout: () => { throw new Error("prefetch must not run in this scenario") } },
    "@/lib/ui/codevalancheStudioBackgroundReads": { runCodevalancheStudioBackgroundRead: () => { throw new Error("prefetch must not run in this scenario") } },
    "@/lib/codevalanche/workspace/workspaceConversationTypes.ts": conversationTypes,
    "./useStudioRequestedNewTask.ts": { useStudioRequestedNewTask: () => ({ showsRequestedNewTask: false, endRequestedNewTask() {} }) },
    "./codevalancheStudioConversationData": { buildStudioConversationHref: (w: string, c: string) => `/studio?workspaceId=${w}&conversationId=${c}` },
    "./containers/studioConversationResource": resource,
    "./containers/useStudioConversationHistory": history,
    "../../../lib/generated/contracts/workspace-routes/conversation-report.ts": await import("../../lib/generated/contracts/workspace-routes/conversation-report.ts"),
    "./transcript/useStudioTranscriptSearchTarget.ts": searchTarget,
    "../../../lib/localization/codevalancheStudioLocalization.ts": studioLocalization,
    // 28 Nov 2026 (Ș3): the screen asks through the door with a time limit; here it passes straight to this test's fetch.
    "../../../lib/client-runtime/codevalancheRouteRequest.ts": { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS: 35_000, codevalancheRouteFetchWithin: () => (url: string, init?: RequestInit) => fetch(url, init), requestCodevalancheRoute: (url: string, init?: RequestInit) => fetch(url, init) },
    "./codevalancheStudioFailureMessage.ts": studioFailureMessage,
  })
  return Object.assign(owner.useStudioConversationResourceOwner as (props: unknown) => { selected: any }, {
    history: history.useStudioConversationHistory as (props: unknown) => unknown,
  })
}
const routeParams = new URLSearchParams()

function propsFor(conversationId: string) {
  const entries = server.threads.get(conversationId)!
  const document = documentFor(conversationId, entries, server.revision.get(conversationId)!)
  routeParams.set("conversationId", conversationId)
  return { initialSelected: document, serverSelected: document, composerDraftStorageSubject: { tenantId: "t", userId: "u" }, router: { push: () => {} } }
}
async function settle(runtime: HookRuntime, hook: (props: unknown) => unknown, props: unknown) {
  runtime.render(hook, props)
  for (let i = 0; i < 400; i++) {
    await new Promise((resolve) => setImmediate(resolve))
    if (runtime.dirty) { runtime.render(hook, props); continue }
    if (server.inFlight === 0) {
      await new Promise((resolve) => setImmediate(resolve))
      if (!runtime.dirty && server.inFlight === 0) return runtime.last
    }
  }
  throw new Error("hooks did not settle")
}
function publish(conversationId: string, entries: Entry[]) {
  server.threads.set(conversationId, entries)
  server.revision.set(conversationId, `rev-${conversationId}-${entries.length}-${entries.at(-1)?.body.length ?? 0}-${server.reads.length}`)
}
/**
 * History on demand (owner decision, 9 Oct 2026): the loader reads an older page
 * only when the reader climbs to the start of the transcript — `requestOlder`,
 * which the scroll owner calls — so a scenario that needs the whole thread on
 * screen climbs, one page per climb, the way the reader would.
 */
async function climbToStart(runtime: HookRuntime, hook: (props: unknown) => unknown, props: unknown) {
  let shown = runtime.last
  for (let climb = 0; climb < 100 && shown.conversationHistoryLoad.status !== "complete"; climb++) {
    shown.conversationHistoryLoad.requestOlder()
    shown = await settle(runtime, hook, props)
  }
  return shown
}

const realFetch = globalThis.fetch
for (const [variant, resource] of variants) {
  // Was "B real hooks: open a long thread, it completes, then ...": the thread no
  // longer completes by itself on open; the reader's climb is what reads it.
  test(`[${variant}] B real hooks: open a long thread, the reader climbs to its start, then the server appends a turn / edits / deletes`, async (t) => {
    globalThis.fetch = fakeFetch as unknown as typeof fetch
    t.after(() => { globalThis.fetch = realFetch })
    const hook = await loadHooks(resource)
    const base = thread(100)
    publish("conv", base)
    const runtime = new HookRuntime()
    const readsBeforeOpen = server.reads.length
    let shown = await settle(runtime, hook, propsFor("conv"))
    assert.equal(server.reads.length, readsBeforeOpen, "opening reads nothing older on its own")
    assert.equal(ids(shown.selected).length, 80, "the document's newest window, and the reader is told there is more")
    assert.equal(shown.conversationHistoryLoad.status, "partial")
    shown = await climbToStart(runtime, hook, propsFor("conv"))
    const readsToComplete = server.reads.length
    assert.equal(ids(shown.selected).length, 200, "control: the reader's climb completed the thread (80 carried + one page of 120)")
    assert.equal(readsToComplete - readsBeforeOpen, 1, "one climb, one page")

    // the run ends; the route refresh lands with the new turn in the newest window
    publish("conv", [...base, ...turn("run-new", 100)])
    shown = await settle(runtime, hook, propsFor("conv"))
    const appendedShown = ids(shown.selected).includes("message:run-new-agent")
    const readsAfterRefresh = server.reads.length - readsToComplete
    // an edit in place of the newest answer, then a deletion of that turn
    publish("conv", [...base, ...turn("run-new", 100, "the saved copy of the answer")])
    shown = await settle(runtime, hook, propsFor("conv"))
    const editedBody = shown.selected.conversationReport.entries.find((entry: Entry) => entry.id === "message:run-new-agent")?.body ?? "(absent)"
    publish("conv", base.filter((entry) => entry.relatedId !== "run-099"))
    shown = await settle(runtime, hook, propsFor("conv"))
    const deletedStillShown = ids(shown.selected).includes("message:run-099-agent")
    console.log(`[VERIFY ${variant} B] after refresh with an appended turn: shown=${ids(shown.selected).length} newTurnShown=${appendedShown} extraPageReads=${readsAfterRefresh}; edited body on screen=${JSON.stringify(editedBody)}; deleted turn still shown=${deletedStillShown}; entryTotal on screen=${shown.selected.conversationReport.entryTotal}`)

    // what the reader can do about it: open another conversation and come back, or reload
    publish("other", thread(3, "o"))
    await settle(runtime, hook, propsFor("other"))
    publish("conv", [...base, ...turn("run-new", 100)])
    const back = await settle(runtime, hook, propsFor("conv"))
    const reload = await settle(new HookRuntime(), hook, propsFor("conv"))
    console.log(`[VERIFY ${variant} B] switch away and back: newTurnShown=${ids(back.selected).includes("message:run-new-agent")} (${ids(back.selected).length}); fresh mount (reload): newTurnShown=${ids(reload.selected).includes("message:run-new-agent")} (${ids(reload.selected).length})`)
    assert.equal(ids(back.selected).includes("message:run-new-agent"), true, "control: a conversation switch resets the completion")
    assert.equal(ids(reload.selected).includes("message:run-new-agent"), true, "control: a reload shows the canonical thread")

    assert.equal(appendedShown, true, "the turn the refreshed server payload carries must reach the transcript")
    assert.equal(editedBody, "the saved copy of the answer", "the refreshed body must replace the completed copy")
    assert.equal(deletedStillShown, false, "a turn the server no longer has must leave the transcript")
  })

  test(`[${variant}] B2 real hooks: the thread grew by more than the carried window between two refreshes`, async (t) => {
    globalThis.fetch = fakeFetch as unknown as typeof fetch
    t.after(() => { globalThis.fetch = realFetch })
    const hook = await loadHooks(resource)
    const base = thread(100)
    publish("grow", base)
    const runtime = new HookRuntime()
    await settle(runtime, hook, propsFor("grow"))
    // The reader had read the whole thread (history on demand: by climbing to its start).
    assert.equal(ids((await climbToStart(runtime, hook, propsFor("grow"))).selected).length, 200)
    const grown = [...base]
    for (let k = 0; k < 60; k++) grown.push(...turn(`run-burst-${String(k).padStart(2, "0")}`, 100 + k))
    publish("grow", grown)
    const readsBeforeRefresh = server.reads.length
    let shown = await settle(runtime, hook, propsFor("grow"))
    // No SILENT loss and no automatic walk: a refresh that cannot be joined to what
    // was held reads nothing by itself, and the screen says it is short.
    assert.equal(server.reads.length, readsBeforeRefresh, "the refresh reads nothing older on its own")
    assert.ok(shown.selected.conversationReport.entryTotal > ids(shown.selected).length, "the screen declares itself short")
    assert.notEqual(shown.conversationHistoryLoad.status, "complete")
    // Was: "every entry of the grown thread must end up on screen" with no reader
    // action, i.e. the automatic walk. The same entries arrive when the reader climbs.
    shown = await climbToStart(runtime, hook, propsFor("grow"))
    const missing = grown.map((entry) => entry.id).filter((id) => !ids(shown.selected).includes(id))
    console.log(`[VERIFY ${variant} B2] +120 entries at once: shown=${ids(shown.selected).length}/${grown.length} missing=${missing.length} entryTotal on screen=${shown.selected.conversationReport.entryTotal}`)
    assert.equal(missing.length, 0, "every entry of the grown thread is on screen once the reader climbs to its start")
  })

  test(`[${variant}] B control: a short thread (no completion) follows every refresh`, async (t) => {
    globalThis.fetch = fakeFetch as unknown as typeof fetch
    t.after(() => { globalThis.fetch = realFetch })
    const hook = await loadHooks(resource)
    publish("short", thread(30))
    const runtime = new HookRuntime()
    await settle(runtime, hook, propsFor("short"))
    publish("short", [...thread(30), ...turn("run-new", 30)])
    const shown = await settle(runtime, hook, propsFor("short"))
    assert.equal(ids(shown.selected).includes("message:run-new-agent"), true)
  })

  // -------------------------------------------------------------------------------------------
  // C. What the chat panel renders after a long sitting in one long conversation
  // -------------------------------------------------------------------------------------------
  test(`[${variant}] C chat panel: 21 runs in one sitting in a long thread (local outbox cap = 40 entries)`, async (t) => {
    globalThis.fetch = fakeFetch as unknown as typeof fetch
    t.after(() => { globalThis.fetch = realFetch })
    const hook = await loadHooks(resource)
    let entries = thread(100)
    publish("sit", entries)
    const runtime = new HookRuntime()
    let shown = await settle(runtime, hook, propsFor("sit"))
    let state = { chat: createInitialStudioChatState() } as any
    for (let k = 0; k < 21; k++) {
      const run = `run-today-${String(k).padStart(2, "0")}`
      const pair = turn(run, 100 + k)
      // the live copies the run lifecycle puts in the per-conversation outbox (AgentChatContainer / run lifecycle)
      state = reduceStudioChat(state, { type: "chat/addLocalEntries", entries: [
        { id: `local-${run}-user`, role: "user", title: "You", body: pair[0]!.body, createdAt: pair[0]!.createdAt, modelId: "m", runId: run },
        { id: `local-${run}-assistant`, role: "assistant", title: "Assistant", body: pair[1]!.body, createdAt: pair[1]!.createdAt, modelId: "m", runId: run, status: "done" },
      ] })
      entries = [...entries, ...pair]
      publish("sit", entries)
      shown = await settle(runtime, hook, propsFor("sit"))
    }
    const model = projectCodevalancheStudioConversationReadModel({ serverEntries: shown.selected.conversationReport.entries, localEntries: state.chat.localEntries })
    const runsOnScreen = new Set(model.turns.map((item: { runId: string | null }) => item.runId))
    const todayMissing = Array.from({ length: 21 }, (_, k) => `run-today-${String(k).padStart(2, "0")}`).filter((run) => !runsOnScreen.has(run))
    console.log(`[VERIFY ${variant} C] local outbox holds ${state.chat.localEntries.length} entries; report on screen ${shown.selected.conversationReport.entries.length} entries; today's runs missing from the transcript: ${JSON.stringify(todayMissing)}`)
    assert.deepEqual(todayMissing, [], "every turn of this sitting must stay on screen")
  })
}

test("older history stops automatic retries only for a confirmed permanent deletion", async t => {
  const { history } = await loadHooks(productResource)
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const deleted = "conversation_permanently_deleted"
  for (const [status, code] of [[500, deleted], [503, ""], [404, ""], [410, "other"], [410, deleted]] as const) {
    const runtime = new HookRuntime()
    const reads: string[] = []
    const props = {
      workspaceId: "kept", conversationId: "saved", entriesShown: 80, entryTotal: 120,
      onPage: () => assert.fail("a refusal cannot replace visible history"),
      fetchImpl: async (url: string) => {
        reads.push(url)
        return Response.json({ ok: false, code, error: "same message" }, { status })
      },
    }
    runtime.render(history, props).requestOlder()
    await settle(runtime, history, props)
    for (const delay of [600, 1800, 5400, 10000]) {
      t.mock.timers.tick(delay)
      await settle(runtime, history, props)
    }
    assert.equal(runtime.last.status, "incomplete")
    assert.match(reads[0]!, /\/conversation\?.*slice=1/u)
    assert.equal(reads.length, status === 410 && code === deleted ? 1 : 4, `${status} ${code}`)
  }
})
