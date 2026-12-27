// HISTORY ON DEMAND (owner decision, 9 Oct 2026).
//
// "The app keeps asking for older pages on its own until the whole history is
// read." It did: `useStudioConversationHistory` re-ran its paging effect every
// time a page grew `entriesShown`, so opening a long conversation walked it to
// the oldest entry, one bounded page after another, whether or not anybody ever
// scrolled up. Claude asks for older history only when the reader
// climbs toward the start; this is that.
//
// The REAL hooks run here — `useStudioConversationResourceOwner`, which owns the
// client-side switch and its first page, and `useStudioConversationHistory`,
// which owns every older page — transpiled with the repository's own TypeScript
// and driven by a minimal hook runtime. React and next/navigation are the only
// stand-ins; fetch answers the way the conversation route does.
//
// The law this proves (a performance fix carries a growth test): a 10 000-entry
// conversation opens with ONE page request. On the code before this change the
// same open made 84 (the first page, then 83 more walking to the oldest entry).
// Run against that code with CODEVALANCHE_REMEDIATION_BASELINE=1.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFile } from "node:fs/promises"
import path from "node:path"
import test from "node:test"
import ts from "typescript"

import type { Route } from "@playwright/test"
import {
  buildCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {
  CODEVALANCHE_TRANSCRIPT_OLDER_HISTORY_THRESHOLD_PX,
  resolveCodevalancheTranscriptAnchorCorrection,
  shouldRequestOlderTranscriptHistory,
} from "../../app/studio/_components/transcript/olderHistoryTrigger.ts"
import {
  CODEVALANCHE_TRANSCRIPT_WINDOW_TURNS,
  resolveCodevalancheTranscriptWindow,
  resolveCodevalancheTranscriptWindowExtensionAfterPrepend,
} from "../../app/studio/_components/transcript/visibleWindow.ts"
import * as revealRequests from "../../app/studio/_components/transcript/revealRequest.ts"

const ROOT = path.join(import.meta.dirname, "../..")
/** The last commit that paged on its own, for the red half of the proof. */
const BASELINE_SHA = "6de72f3f01324320708df62f3fe94a8a94b5aa01"
const BASELINE = process.env.CODEVALANCHE_REMEDIATION_BASELINE === "1"

async function productSource(file: string): Promise<string> {
  if (BASELINE) return execFileSync("git", ["show", `${BASELINE_SHA}:${file}`], { cwd: ROOT, encoding: "utf8" })
  return readFile(path.join(ROOT, file), "utf8")
}

function evaluate(file: string, source: string, modules: Record<string, unknown>): Record<string, unknown> {
  const code = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    fileName: file,
  }).outputText
  const module = { exports: {} as Record<string, unknown> }
  new Function("require", "module", "exports", code)((name: string) => {
    if (!(name in modules)) throw new Error(`${file}: unexpected import ${name}`)
    return modules[name]
  }, module, module.exports)
  return module.exports
}

// ---------------------------------------------------------------------------------------------
// A hook runtime: one component, effects run after every render, renders until state settles.
// ---------------------------------------------------------------------------------------------
type Slot = { value?: unknown; deps?: readonly unknown[]; current?: unknown; cleanup?: unknown; set?: unknown }
class HookRuntime {
  slots: Slot[] = []
  cursor = 0
  dirty = false
  effects: Array<() => void> = []
  last: any = null
  static active: HookRuntime | null = null
  same(a?: readonly unknown[], b?: readonly unknown[]) {
    return !!a && !!b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]))
  }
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
  unmount() {
    for (const slot of this.slots) if (typeof slot?.cleanup === "function") (slot.cleanup as () => void)()
  }
}
const ReactShim = new Proxy({}, { get: (_target, name: string) => (...args: unknown[]) => (HookRuntime.active as any)[name](...args) })

// ---------------------------------------------------------------------------------------------
// The conversation route, as far as a slice read uses it: pages counted from the newest end,
// ending right before `beforeEntryId` when the reader sends one.
// ---------------------------------------------------------------------------------------------
type Entry = { id: string; kind: "user" | "agent"; title: string; body: string; createdAt: string }
type Read = { conversationId: string; limit: number; before: number; beforeEntryId: string | null; signal: AbortSignal | null }
const T0 = Date.UTC(2026, 9, 9, 8, 0, 0)
function threadOf(prefix: string, length: number): Entry[] {
  return Array.from({ length }, (_, index) => ({
    id: `message:${prefix}-${String(index).padStart(5, "0")}`,
    kind: index % 2 === 0 ? "user" : "agent",
    title: index % 2 === 0 ? "You" : "Assistant",
    body: `${prefix} entry ${index}`,
    createdAt: new Date(T0 + index * 1000).toISOString(),
  }))
}

function createServer() {
  const threads = new Map<string, Entry[]>()
  const reads: Read[] = []
  let inFlight = 0
  let failing = false
  let restateOlder = false
  const held: Array<() => void> = []
  let holding = false
  let historyRevision: string | null = null
  const fetchImpl = async (input: string, init?: { signal?: AbortSignal }) => {
    const url = new URL(input, "http://127.0.0.1")
    const conversationId = url.searchParams.get("conversationId") ?? ""
    const all = threads.get(conversationId) ?? []
    const limit = Number(url.searchParams.get("limit") ?? 120)
    const before = Number(url.searchParams.get("before") ?? 0)
    const beforeEntryId = url.searchParams.get("beforeEntryId")
    reads.push({ conversationId, limit, before, beforeEntryId, signal: init?.signal ?? null })
    inFlight += 1
    try {
      if (holding) await new Promise<void>((resolve) => held.push(resolve))
      if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError")
      // Only OLDER pages fail: a first page that fails sends the shell to the
      // server navigation, which is a different path from the one under test.
      if (failing && before > 0) return { ok: false, status: 500, json: async () => ({ ok: false, error: "history page unavailable" }) }
      const anchorIndex = beforeEntryId ? all.findIndex((entry) => entry.id === beforeEntryId) : -1
      const end = anchorIndex >= 0 ? anchorIndex : all.length - before
      const start = Math.max(0, end - limit)
      const revision = before > 0 && historyRevision ? historyRevision : `rev-${conversationId}`
      const body = {
        ok: true,
        revision,
        slice: {
          selectedConversationId: conversationId,
          selectedConversationArchived: false,
          conversationReport: { workspaceId: "cws_a", entries: restateOlder && before > 0 ? all.slice(-limit) : all.slice(start, end), entryTotal: all.length, entriesTruncated: false },
          agentLoopHistory: [], sourceDecisionDiagnostics: [], startProvenance: null,
        },
        page: { total: all.length, returned: end - start, olderRemaining: start, limit,
          ...(before > 0 && historyRevision ? { revisionChanged: url.searchParams.get("ifRevision") !== revision } : {}) },
      }
      return { ok: true, status: 200, json: async () => body }
    } finally {
      inFlight -= 1
    }
  }
  return {
    threads, reads, fetchImpl,
    get inFlight() { return inFlight },
    fail(value: boolean) { failing = value },
    restate(value: boolean) { restateOlder = value },
    hold(value: boolean) { holding = value },
    reportHistoryRevision(revision: string) { historyRevision = revision },
    release() { held.splice(0).forEach((resolve) => resolve()) },
  }
}

async function loadOwner() {
  const conversationTypes = await import("../../lib/codevalanche/workspace/workspaceConversationTypes.ts")
  const entryBound = await import("../../lib/codevalanche/workspace/workspaceConversationEntryBound.ts")
  const revision = await import("../../lib/codevalanche/workspace/workspaceConversationRevision.ts")
  // The hooks' failure sentences come from the Studio bundle (live register #84): the real translator.
  const studioLocalization = await import("../../lib/localization/codevalancheStudioLocalization.ts")
  // #155 (b): a refused read throws the one Studio request error (the real helper).
  const studioFailureMessage = await import("../../app/studio/_components/codevalancheStudioFailureMessage.ts")
  const resourceFile = "app/studio/_components/containers/studioConversationResource.ts"
  const resource = evaluate(resourceFile, await productSource(resourceFile), {
    "../../../../lib/generated/contracts/workspace-routes/index.ts": await import("../../lib/generated/contracts/workspace-routes/index.ts"),
    "../../../../lib/codevalanche/workspace/workspaceConversationTypes.ts": conversationTypes,
    "../../../../lib/codevalanche/workspace/workspaceConversationEntryBound.ts": entryBound,
    "../../../../lib/codevalanche/workspace/workspaceConversationRevision.ts": revision,
  })
  const historyFile = "app/studio/_components/containers/useStudioConversationHistory.ts"
  const history = evaluate(historyFile, await productSource(historyFile), {
    react: ReactShim,
    "./studioConversationResource.ts": resource,
    "../../../../lib/generated/contracts/workspace-routes/conversation-report.ts": await import("../../lib/generated/contracts/workspace-routes/conversation-report.ts"),
    "../boot/codevalancheStudioReadRecovery.ts": await import("../../app/studio/_components/boot/codevalancheStudioReadRecovery.ts"),
    "./studioContainerErrors.ts": await import("../../app/studio/_components/containers/studioContainerErrors.ts"),
    "../../../../lib/localization/codevalancheStudioLocalization.ts": studioLocalization,
    // 28 Nov 2026 (Ș3): the screen asks through the door with a time limit; here it passes straight to this test's fetch.
    "../../../../lib/client-runtime/codevalancheRouteRequest.ts": { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS: 35_000, codevalancheRouteFetchWithin: () => (url: string, init?: RequestInit) => fetch(url, init), requestCodevalancheRoute: (url: string, init?: RequestInit) => fetch(url, init) },
  })
  const ownerFile = "app/studio/_components/useStudioConversationResourceOwner.ts"
  const targetFile = "app/studio/_components/transcript/useStudioTranscriptSearchTarget.ts"
  const searchTarget = BASELINE ? {} : evaluate(targetFile, await productSource(targetFile), {
    react: ReactShim, "./revealRequest.ts": revealRequests,
  })
  const owner = evaluate(ownerFile, await productSource(ownerFile), {
    react: ReactShim,
    "next/navigation": { useSearchParams: () => routeParams },
    "@/lib/client-runtime/codevalancheHeldAsks.ts": await import("../../lib/client-runtime/codevalancheHeldAsks.ts"),
    // Warming the neighbours is a separate, bounded read (Lot 3, step 5) and not what this counts.
    "@/lib/ui/browserTimer": { scheduleCancellableBrowserTimeout: () => () => {} },
    "@/lib/ui/codevalancheStudioBackgroundReads": { runCodevalancheStudioBackgroundRead: (read: () => unknown) => read() },
    "@/lib/codevalanche/workspace/workspaceConversationTypes.ts": conversationTypes,
    "./useStudioRequestedNewTask.ts": { useStudioRequestedNewTask: () => ({ showsRequestedNewTask: false, endRequestedNewTask() {} }) },
    "./codevalancheStudioConversationData": {
      buildStudioConversationHref: (w: string, c: string) => `/studio?workspaceId=${w}&conversationId=${c}`,
    },
    "./containers/studioConversationResource": resource,
    "./containers/useStudioConversationHistory": history,
    "../../../lib/generated/contracts/workspace-routes/conversation-report.ts": await import("../../lib/generated/contracts/workspace-routes/conversation-report.ts"),
    "./transcript/useStudioTranscriptSearchTarget.ts": searchTarget,
    "../../../lib/localization/codevalancheStudioLocalization.ts": studioLocalization,
    // 28 Nov 2026 (Ș3): the screen asks through the door with a time limit; here it passes straight to this test's fetch.
    "../../../lib/client-runtime/codevalancheRouteRequest.ts": { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS: 35_000, codevalancheRouteFetchWithin: () => (url: string, init?: RequestInit) => fetch(url, init), requestCodevalancheRoute: (url: string, init?: RequestInit) => fetch(url, init) },
    "./codevalancheStudioFailureMessage.ts": studioFailureMessage,
  })
  return owner.useStudioConversationResourceOwner as (props: unknown) => any
}
const routeParams = new URLSearchParams()

const LONG = 10_000
function payloadFor(server: ReturnType<typeof createServer>) {
  const home = server.threads.get("cwc_home")!
  const summary = (id: string) => ({
    id, title: id, updatedAt: "2026-10-09T08:00:00.000Z",
    lastActivityOrder: server.threads.get(id)!.length, lastRunId: null, archived: false,
  })
  return {
    workspace: { id: "cws_a", name: "A", rootDir: "C:/a" },
    selectedConversationId: "cwc_home",
    selectedConversationArchived: false,
    selectedPathRequested: false,
    conversationReport: { entries: home, entryTotal: home.length, entriesTruncated: false },
    agentLoopHistory: [], sourceDecisionDiagnostics: [], startProvenance: null,
    conversationSummaries: ["cwc_home", "cwc_long", "cwc_other"].map(summary),
  }
}

async function mount(t: import("node:test").TestContext, length = LONG) {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const server = createServer()
  server.threads.set("cwc_home", threadOf("home", 4))
  server.threads.set("cwc_long", threadOf("long", length))
  server.threads.set("cwc_other", threadOf("other", 300))
  const realFetch = globalThis.fetch
  globalThis.fetch = server.fetchImpl as unknown as typeof fetch
  const hook = await loadOwner()
  const runtime = new HookRuntime()
  const payload = payloadFor(server)
  const refreshes: string[] = []
  const props = {
    initialSelected: payload,
    serverSelected: payload,
    composerDraftStorageSubject: { tenantId: "t", userId: "u" },
    router: { push: () => {}, refresh: () => refreshes.push(routeParams.get("conversationId") ?? "") },
  }
  t.after(() => { runtime.unmount(); globalThis.fetch = realFetch })
  routeParams.set("workspaceId", "cws_a")
  routeParams.set("conversationId", "cwc_home")
  routeParams.delete("messageId")
  const render = () => runtime.render(hook, props)
  /** Renders until every read has answered and nothing changed, plus a grace for late timers. */
  const settle = async (graceMs = 50) => {
    render()
    for (let i = 0; i < 5_000; i++) {
      await new Promise((resolve) => setImmediate(resolve))
      if (runtime.dirty) { render(); continue }
      if (server.inFlight === 0) {
        t.mock.timers.tick(graceMs)
        await new Promise<void>(resolve => setImmediate(resolve))
        if (!runtime.dirty && server.inFlight === 0) return runtime.last
        render()
      }
    }
    throw new Error("hooks did not settle")
  }
  const open = async (conversationId: string) => {
    routeParams.set("conversationId", conversationId)
    return settle()
  }
  const readsOf = (conversationId: string) => server.reads.filter((read) => read.conversationId === conversationId)
  const shown = () => (runtime.last.selected.conversationReport.entries as Entry[]).map((entry) => entry.id)
  const publishNative = (conversationId: string, limit: number, updatedAt = "2026-10-09T09:00:00.000Z") => {
    const current = payloadFor(server)
    const entries = server.threads.get(conversationId)!
    const refreshed = {
      ...current,
      selectedConversationId: conversationId,
      conversationSummaries: current.conversationSummaries.map(row => row.id === conversationId ? { ...row, updatedAt } : row),
      conversationReport: { entries: entries.slice(-limit), entryTotal: entries.length, entriesTruncated: entries.length > limit },
    }
    props.initialSelected = refreshed
    props.serverSelected = refreshed
    render()
  }
  return { server, runtime, render, settle, open, readsOf, shown, publishNative, refreshes }
}

test("an older page at the displayed native revision needs no additional read", async t => {
  const app = await mount(t, 122)
  const view = await app.open("cwc_long")
  app.server.reportHistoryRevision("rev-cwc_long")
  view.conversationHistoryLoad.requestWhole()
  const settled = await app.settle()
  assert.equal(settled.conversationHistoryLoad.status, "complete")
  assert.equal(app.shown().length, 122)
  assert.equal(app.readsOf("cwc_long").length, 2)
  assert.deepEqual(app.refreshes, [])
})

test("history revalidates the moved native window once and retains the older anchor", async t => {
  const app = await mount(t, 122)
  const view = await app.open("cwc_long")
  const before = app.server.threads.get("cwc_long")!
  const newest = { ...before.at(-1)!, id: "message:newest-native", body: "Newest committed prompt", createdAt: new Date(T0 + before.length * 1000).toISOString() }
  app.server.threads.set("cwc_long", [...before, newest])
  app.server.reportHistoryRevision("2026-10-09T09:00:00.000Z~123~")
  view.conversationHistoryLoad.requestWhole()
  const held = await app.settle()
  assert.deepEqual(app.refreshes, ["cwc_long"])
  assert.equal(held.conversationHistoryLoad.status, "incomplete")
  assert.equal(app.shown()[0], before[0]!.id)
  const edited = { ...before.at(-1)!, body: "Fresh body for the overlapping row" }
  app.server.threads.set("cwc_long", [...before.slice(0, -1), edited, newest])
  app.publishNative("cwc_long", 80)
  const current = await app.settle()
  assert.equal(current.conversationHistoryLoad.status, "complete")
  assert.equal(current.selected.conversationReport.entryTotal, 123)
  assert.equal(current.selected.conversationReport.entries.at(-2).body, edited.body)
  assert.equal(app.shown().at(-1), newest.id)
  assert.equal(app.shown()[0], before[0]!.id)
  assert.equal(app.readsOf("cwc_long").length, 2)
  assert.deepEqual(app.refreshes, ["cwc_long"])
})

test("an older reply leaves a fresher visible native window in place", async t => {
  const app = await mount(t, 122)
  const view = await app.open("cwc_long")
  const before = app.server.threads.get("cwc_long")!
  app.server.reportHistoryRevision("rev-cwc_long")
  app.server.hold(true)
  view.conversationHistoryLoad.requestWhole()
  app.render()
  await new Promise(resolve => setImmediate(resolve))
  const edited = { ...before.at(-1)!, body: "Fresh body while the older read is out" }
  app.server.threads.set("cwc_long", [...before.slice(0, -1), edited])
  app.publishNative("cwc_long", 120)
  app.server.hold(false)
  app.server.release()
  const current = await app.settle()
  assert.equal(current.selected.conversationReport.entries.at(-1).body, edited.body)
  assert.equal(current.conversationHistoryLoad.status, "complete")
  assert.equal(app.shown()[0], before[0]!.id)
  assert.deepEqual(app.refreshes, [])
})

test("an unseen native revision revalidates even when the visible total is unchanged", async t => {
  const app = await mount(t, 122)
  const view = await app.open("cwc_long")
  const before = app.server.threads.get("cwc_long")!
  app.server.hold(true)
  view.conversationHistoryLoad.requestWhole()
  app.render()
  await new Promise(resolve => setImmediate(resolve))

  const interim = { ...before.at(-1)!, body: "Body published while the older page was out" }
  app.server.threads.set("cwc_long", [...before.slice(0, -1), interim])
  app.publishNative("cwc_long", 120)

  const canonical = { ...interim, id: "message:replaced-native", body: "Canonical replacement at the same total" }
  app.server.threads.set("cwc_long", [...before.slice(0, -1), canonical])
  app.server.reportHistoryRevision("2026-10-09T10:00:00.000Z~122~")
  app.server.hold(false)
  app.server.release()

  const pending = await app.settle()
  assert.deepEqual(app.refreshes, ["cwc_long"], "equal totals do not make two distinct native revisions equivalent")
  assert.equal(pending.conversationHistoryLoad.status, "incomplete")
  assert.equal(pending.conversationHistoryLoad.olderRemaining, 0)
  assert.equal(app.shown()[0], before[0]!.id)
  assert.equal(pending.selected.conversationReport.entries.at(-1).body, interim.body)

  app.publishNative("cwc_long", 120, "2026-10-09T10:00:00.000Z")
  const current = await app.settle()
  assert.equal(current.conversationHistoryLoad.status, "complete")
  assert.equal(current.selected.conversationReport.entryTotal, 122)
  assert.equal(app.shown().length, 122)
  assert.equal(app.shown()[0], before[0]!.id)
  assert.equal(app.shown().at(-1), canonical.id)
  assert.ok(!app.shown().includes(interim.id))
  assert.deepEqual(app.refreshes, ["cwc_long"])
})

test("a moved page from the conversation just left cannot refresh its replacement", async t => {
  const app = await mount(t, 122)
  const view = await app.open("cwc_long")
  const before = app.server.threads.get("cwc_long")!
  app.server.threads.set("cwc_long", [...before, { ...before.at(-1)!, id: "message:unseen-native" }])
  app.server.reportHistoryRevision("2026-10-09T09:00:00.000Z~123~")
  app.server.hold(true)
  view.conversationHistoryLoad.requestWhole()
  app.render()
  await new Promise(resolve => setImmediate(resolve))
  const older = app.readsOf("cwc_long").at(-1)
  assert.equal(older?.before, 120)
  app.server.hold(false)
  const next = app.open("cwc_other")
  await new Promise(resolve => setImmediate(resolve))
  app.server.release()
  const current = await next
  assert.equal(older?.signal?.aborted, true)
  assert.equal(current.selected.selectedConversationId, "cwc_other")
  assert.ok(app.shown().every(id => id.startsWith("message:other-")))
  assert.deepEqual(app.refreshes, [])
})

test("a search link reads through the page containing its marker and leaves earlier pages unread", async (t) => {
  const app = await mount(t, 2_000)
  const marker = "message:long-01690"
  const jumps: string[] = []
  t.after(revealRequests.subscribeCodevalancheTranscriptRevealRequests((request) => {
    if (request.intent === "search") jumps.push(request.messageId)
  }))
  await app.open("cwc_long")
  assert.ok(!app.shown().includes(marker), "the newest page does not contain the search match")

  routeParams.set("messageId", marker)
  const state = await app.settle()
  assert.deepEqual(app.readsOf("cwc_long").map((read) => read.before), [0, 120, 240])
  assert.ok(app.shown().includes(marker))
  assert.equal(state.conversationHistoryLoad.olderRemaining, 1_640)
  assert.deepEqual(jumps, [marker])
})

test("a search arriving during an older read can proceed after that read returns no new rows", async (t) => {
  const app = await mount(t, 2_000)
  const marker = "message:long-01790"
  const state = await app.open("cwc_long")
  app.server.hold(true)
  app.server.restate(true)
  state.conversationHistoryLoad.requestOlder()
  app.render()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(app.runtime.last.conversationHistoryLoad.status, "loading")
  routeParams.set("messageId", marker)
  app.render()
  app.server.hold(false)
  app.server.release()
  await new Promise((resolve) => setImmediate(resolve))
  app.server.restate(false)
  await app.settle()
  assert.deepEqual(app.readsOf("cwc_long").map((read) => read.before), [0, 120, 120])
  assert.ok(app.shown().includes(marker))
})

test("GROWTH: opening a 10 000-entry conversation asks for exactly one page, not its whole history", async (t) => {
  const app = await mount(t)
  await app.settle()
  assert.equal(app.server.reads.length, 0, "the conversation the document carries needs no read")

  const opened = await app.open("cwc_long")
  const reads = app.readsOf("cwc_long")
  console.log(`[VERIFY growth] open of a ${LONG}-entry conversation: ${reads.length} page request(s), ${app.shown().length} entries in memory${BASELINE ? " (BASELINE)" : ""}`)
  assert.equal(reads.length, 1, `one page at open, saw ${reads.length}: ${JSON.stringify(reads.slice(0, 3).map(({ signal: _signal, ...read }) => read))}…`)
  assert.equal(reads[0]!.before, 0, "the one page is the newest")
  assert.equal(app.shown().length, 120)
  assert.equal(app.shown().at(-1), `message:long-${String(LONG - 1).padStart(5, "0")}`)
  // The reader is told there is more, and nothing is being fetched for it.
  assert.equal(opened.conversationHistoryLoad.status, "partial")
  assert.equal(opened.conversationHistoryLoad.olderRemaining, LONG - 120)
  // Not a race the open happened to win: nothing else leaves on its own later.
  t.mock.timers.tick(300)
  await app.settle()
  app.render()
  assert.equal(app.readsOf("cwc_long").length, 1)
})

test("scrolling up asks for exactly one more page, once, however often the reader nudges", async (t) => {
  const app = await mount(t)
  await app.settle()
  let state = await app.open("cwc_long")
  assert.equal(app.readsOf("cwc_long").length, 1)

  // The scroll owner calls this on every reader scroll near the start; a burst of
  // them while the page is out must stay ONE request.
  app.server.hold(true)
  state.conversationHistoryLoad.requestOlder()
  app.render()
  state = app.runtime.last
  assert.equal(state.conversationHistoryLoad.status, "loading", "the transcript can show the quiet loading row")
  for (let nudge = 0; nudge < 5; nudge++) {
    state.conversationHistoryLoad.requestOlder()
    app.render()
    state = app.runtime.last
  }
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(app.readsOf("cwc_long").length, 2, "one page in flight, never a second beside it")
  app.server.hold(false)
  app.server.release()
  state = await app.settle()

  const reads = app.readsOf("cwc_long")
  assert.equal(reads.length, 2, `exactly one more page, saw ${reads.length}`)
  assert.equal(reads[1]!.limit, 120)
  assert.equal(reads[1]!.before, 120, "the page ends where the newest one began")
  assert.equal(reads[1]!.beforeEntryId, `message:long-${String(LONG - 120).padStart(5, "0")}`, "anchored on the oldest entry on screen")
  assert.equal(app.shown().length, 240)
  assert.deepEqual(app.shown().slice(0, 1), [`message:long-${String(LONG - 240).padStart(5, "0")}`])
  assert.equal(state.conversationHistoryLoad.status, "partial")
  assert.equal(state.conversationHistoryLoad.olderRemaining, LONG - 240)
  // And it stops there: the page that landed does not ask for the next one.
  t.mock.timers.tick(300)
  await app.settle()
  app.render()
  assert.equal(app.readsOf("cwc_long").length, 2)

  // The next climb is the next page, and only that.
  state.conversationHistoryLoad.requestOlder()
  await app.settle()
  assert.equal(app.readsOf("cwc_long").length, 3)
  assert.equal(app.readsOf("cwc_long")[2]!.before, 240)
  assert.equal(app.shown().length, 360)
})

test("no request leaves for a conversation the reader has left: the page in flight is aborted and its retry never fires", async (t) => {
  const app = await mount(t)
  await app.settle()
  let state = await app.open("cwc_long")

  // A page in flight when the reader switches.
  app.server.hold(true)
  state.conversationHistoryLoad.requestOlder()
  app.render()
  await new Promise((resolve) => setImmediate(resolve))
  const inFlight = app.readsOf("cwc_long")
  assert.equal(inFlight.length, 2)
  routeParams.set("conversationId", "cwc_other")
  app.render()
  assert.equal(inFlight[1]!.signal?.aborted, true, "the older page of the thread that was left is cancelled")
  app.server.hold(false)
  app.server.release()
  state = await app.settle()
  assert.equal(state.selected.selectedConversationId, "cwc_other")
  assert.ok(!app.shown().some((id) => id.startsWith("message:long-")), "a late page of the old thread cannot publish into the new one")
  assert.equal(app.readsOf("cwc_long").length, 2, "nothing more for the old thread")
  assert.equal(app.readsOf("cwc_other").length, 1, "the new thread: its first page, and nothing else on its own")

  // A failed page arms a bounded retry. Leaving the thread must disarm it.
  state = await app.open("cwc_long")
  const before = app.readsOf("cwc_long").length
  app.server.fail(true)
  state.conversationHistoryLoad.requestOlder()
  state = await app.settle()
  assert.equal(state.conversationHistoryLoad.status, "incomplete", "a failure is still visible")
  assert.equal(app.readsOf("cwc_long").length, before + 1)
  routeParams.set("conversationId", "cwc_other")
  await app.settle()
  // Past the first automatic retry (600 ms): a timer that survived the switch would have read again.
  t.mock.timers.tick(900)
  await app.settle()
  app.render()
  assert.equal(app.readsOf("cwc_long").length, before + 1, "the retry of the thread that was left never fired")
  app.server.fail(false)
})

test("a failed page stays visible and retryable, and the retry asks for that page only", async (t) => {
  const app = await mount(t)
  await app.settle()
  let state = await app.open("cwc_long")
  app.server.fail(true)
  state.conversationHistoryLoad.requestOlder()
  state = await app.settle()
  assert.equal(state.conversationHistoryLoad.status, "incomplete")
  assert.equal(state.conversationHistoryLoad.olderRemaining, LONG - 120)
  assert.equal(app.shown().length, 120, "a failed page does not change what is on screen")
  // Scrolling again while it is failed does not hammer the sidecar: the retry is the way forward.
  const failedReads = app.readsOf("cwc_long").length
  state.conversationHistoryLoad.requestOlder()
  app.render()
  assert.equal(app.readsOf("cwc_long").length, failedReads)
  app.server.fail(false)
  app.runtime.last.conversationHistoryLoad.retry()
  state = await app.settle()
  assert.equal(state.conversationHistoryLoad.status, "partial")
  assert.equal(app.shown().length, 240)
  const last = app.readsOf("cwc_long").at(-1)!
  assert.equal(last.before, 120, "the retry re-asks for the page that failed")
  t.mock.timers.tick(300)
  await app.settle()
  app.render()
  assert.equal(app.readsOf("cwc_long").length, failedReads + 1, "and stops there")
})

test("the reader who asks for the whole thread (select all, find) gets it in one read", async (t) => {
  const app = await mount(t)
  await app.settle()
  const state = await app.open("cwc_long")
  state.conversationHistoryLoad.requestWhole()
  const settled = await app.settle()
  const reads = app.readsOf("cwc_long")
  assert.equal(reads.length, 2, "one read for everything older, not eighty-three")
  assert.equal(reads[1]!.limit, LONG - 120)
  assert.equal(app.shown().length, LONG)
  assert.equal(settled.conversationHistoryLoad.status, "complete")
})

// ---------------------------------------------------------------------------------------------
// The pure rules the scroll owner and the visible window apply.
// ---------------------------------------------------------------------------------------------
test("a climb asks only near the start, only once every loaded turn is open, and never for a layout clamp", () => {
  const near = CODEVALANCHE_TRANSCRIPT_OLDER_HISTORY_THRESHOLD_PX
  const climb = { cause: "scroll" as const, scrollHeight: 9000, collapsedTurns: 0, showingThisConversation: true }
  // The reader scrolled up, within the threshold, on unchanged content.
  assert.equal(shouldRequestOlderTranscriptHistory({ ...climb, scrollTop: near, previous: { scrollTop: near + 200, scrollHeight: 9000 } }), true)
  // Far from the start: nothing (opening a thread puts the reader at the newest end).
  assert.equal(shouldRequestOlderTranscriptHistory({ ...climb, scrollTop: near + 1, previous: { scrollTop: 8000, scrollHeight: 9000 } }), false)
  // Scrolling DOWN near the start, or a first event with nothing to compare: not a climb.
  assert.equal(shouldRequestOlderTranscriptHistory({ ...climb, scrollTop: 300, previous: { scrollTop: 200, scrollHeight: 9000 } }), false)
  assert.equal(shouldRequestOlderTranscriptHistory({ ...climb, scrollTop: 0, previous: null }), false)
  // A long thread swapped for a short one clamps scrollTop toward 0: the content changed size.
  assert.equal(shouldRequestOlderTranscriptHistory({ ...climb, scrollTop: 0, previous: { scrollTop: 8000, scrollHeight: 20000 } }), false)
  // Loaded turns still collapsed behind the visible window open first, and cost no read.
  assert.equal(shouldRequestOlderTranscriptHistory({ ...climb, collapsedTurns: 40, scrollTop: 0, previous: { scrollTop: 400, scrollHeight: 9000 } }), false)
  // The previous thread still on screen during a switch is never this thread's climb.
  assert.equal(shouldRequestOlderTranscriptHistory({ ...climb, showingThisConversation: false, scrollTop: 0, previous: { scrollTop: 400, scrollHeight: 9000 } }), false)
  // A wheel turned upward at the very top is intent, where no scroll event can fire.
  assert.equal(shouldRequestOlderTranscriptHistory({ ...climb, cause: "wheel-up", scrollTop: 0, previous: null }), true)
  assert.equal(shouldRequestOlderTranscriptHistory({ ...climb, cause: "wheel-up", scrollTop: near + 1, previous: null }), false)
})

test("the reader's message is put back only when nothing scrolled since it was taken", () => {
  const anchor = { conversationKey: "ws:a", messageId: "m1", offsetTop: 40, scrollTop: 0 }
  // At scrollTop 0 the browser does not anchor: content landed above, the message moved 300px.
  assert.equal(resolveCodevalancheTranscriptAnchorCorrection({ anchor, conversationKey: "ws:a", scrollTop: 0, currentOffsetTop: 340 }), 300)
  // The browser (or the reader) already moved the scroll position: correcting again would move them twice.
  assert.equal(resolveCodevalancheTranscriptAnchorCorrection({ anchor, conversationKey: "ws:a", scrollTop: 300, currentOffsetTop: 40 }), 0)
  // Sub-pixel noise, a vanished message, another thread: nothing.
  assert.equal(resolveCodevalancheTranscriptAnchorCorrection({ anchor, conversationKey: "ws:a", scrollTop: 0, currentOffsetTop: 40.5 }), 0)
  assert.equal(resolveCodevalancheTranscriptAnchorCorrection({ anchor, conversationKey: "ws:a", scrollTop: 0, currentOffsetTop: null }), 0)
  assert.equal(resolveCodevalancheTranscriptAnchorCorrection({ anchor, conversationKey: "ws:b", scrollTop: 0, currentOffsetTop: 340 }), 0)
  assert.equal(resolveCodevalancheTranscriptAnchorCorrection({ anchor: null, conversationKey: "ws:a", scrollTop: 0, currentOffsetTop: 340 }), 0)
})

test("older turns landing in front keep every rendered turn rendered; growth at the newest end slides the window as before", () => {
  const ids = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => `t${from + index}`)
  // A 50-turn thread is rendered whole. The reader's climb brings 120 older turns.
  const before = resolveCodevalancheTranscriptWindow({ totalTurns: 50, extendedBy: 0 })
  assert.equal(before.windowed, false)
  const after = ids(-120, 50)
  const unheld = resolveCodevalancheTranscriptWindow({ totalTurns: after.length, extendedBy: 0 })
  assert.equal(unheld.renderedCount, CODEVALANCHE_TRANSCRIPT_WINDOW_TURNS, "left alone, the window would cut the reader's turns away")
  const held = resolveCodevalancheTranscriptWindowExtensionAfterPrepend({
    previous: { firstTurnId: "t0", firstRenderedTurnId: "t0" },
    turnIds: after,
    extendedBy: 0,
  })
  const window = resolveCodevalancheTranscriptWindow({ totalTurns: after.length, extendedBy: held })
  assert.equal(after[window.renderedFrom], "t0", "the first turn the reader could see is still rendered")
  assert.equal(window.renderedCount, 50)
  assert.equal(window.collapsedCount, 120, "the new turns wait in the history strip")
  // A windowed thread already counts from the newest end: a prepend changes nothing.
  assert.equal(resolveCodevalancheTranscriptWindowExtensionAfterPrepend({
    previous: { firstTurnId: "t0", firstRenderedTurnId: "t60" },
    turnIds: ids(-120, 100),
    extendedBy: 0,
  }), 0)
  // Growth at the newest end (a live run) is not a prepend.
  assert.equal(resolveCodevalancheTranscriptWindowExtensionAfterPrepend({
    previous: { firstTurnId: "t0", firstRenderedTurnId: "t0" },
    turnIds: ids(0, 70),
    extendedBy: 0,
  }), 0)
  // A replaced thread (the previous first turn is gone) is not a prepend either.
  assert.equal(resolveCodevalancheTranscriptWindowExtensionAfterPrepend({
    previous: { firstTurnId: "t0", firstRenderedTurnId: "t0" },
    turnIds: ids(500, 700),
    extendedBy: 7,
  }), 7)
})

// ---------------------------------------------------------------------------------------------
// THE REAL CLIMB, in Chromium: the real resource owner, the real loader, the real scroll owner
// and the real history strip, over a real scroll container. Only the transcript rows are plain
// boxes. A mouse wheel is what asks; nothing else may.
// ---------------------------------------------------------------------------------------------
const climbEntry = `
import React from "react";
import { createRoot } from "react-dom/client";
import { useStudioConversationResourceOwner } from "@/app/studio/_components/useStudioConversationResourceOwner";
import { useAgentChatScrollController } from "@/app/studio/_components/containers/useAgentChatScrollController";
import { CodevalancheStudioTranscriptCollapsedHistory } from "@/app/studio/_components/transcript/CodevalancheStudioTranscriptCollapsedHistory";
const summary = (id, length) => ({ id, title: id, updatedAt: "2026-10-09T08:00:00.000Z", lastActivityOrder: length, lastRunId: null, archived: false });
const home = Array.from({ length: 4 }, (_, index) => ({ id: "message:home-" + index, kind: index % 2 ? "agent" : "user", title: "", body: "home " + index, createdAt: new Date(${T0} + index * 1000).toISOString() }));
const payload = {
  workspace: { id: "cws_a", name: "A", rootDir: "C:/a" }, selectedConversationId: "cwc_home", selectedConversationArchived: false,
  selectedPathRequested: false, conversationReport: { entries: home, entryTotal: home.length, entriesTruncated: false },
  agentLoopHistory: [], sourceDecisionDiagnostics: [], startProvenance: null,
  conversationSummaries: [summary("cwc_home", 4), summary("cwc_long", ${LONG})],
};
window.__route = "conversationId=cwc_home";
function Probe() {
  const [, rerender] = React.useReducer((value) => value + 1, 0);
  window.__open = (id) => { window.__route = "conversationId=" + id; rerender(); };
  const owner = useStudioConversationResourceOwner({ initialSelected: payload, serverSelected: payload,
    composerDraftStorageSubject: { tenantId: "t", userId: "u" }, router: { push: () => {} } });
  const selected = owner.selected;
  const entries = selected.conversationReport.entries;
  const load = owner.conversationHistoryLoad;
  const scroll = useAgentChatScrollController({
    workspaceId: "cws_a", conversationId: selected.selectedConversationId, conversationEntryCount: entries.length,
    transcriptMessageIds: entries.map((entry) => entry.id), latestRunId: null, pendingPromptId: null,
    pendingPromptCreatedAt: null, streamingContentLength: 0, noticeCount: 0, isRunningAgent: false,
    onRequestOlderHistory: load.requestOlder, dispatch: () => {},
  });
  window.__state = { status: load.status, olderRemaining: load.olderRemaining, count: entries.length, conversationId: selected.selectedConversationId };
  React.useLayoutEffect(() => {
    if (window.__deliverLayoutScroll && entries.length === 240) {
      scroll.chatScrollRef.current?.dispatchEvent(new Event("scroll"));
    }
  }, [entries.length, scroll.chatScrollRef]);
  return React.createElement("div", { ref: scroll.chatScrollRef, onScroll: scroll.handleChatScroll, onWheel: scroll.handleChatWheel,
      "data-testid": "scroller", style: { height: 500, overflow: "auto", overflowAnchor: window.__deliverLayoutScroll ? "none" : undefined } },
    React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: 24 } },
      React.createElement("div", { "data-testid": "codevalanche-deferred-chat-transcript", "data-conversation-key": selected.selectedConversationId, style: { display: "contents" } },
        React.createElement(CodevalancheStudioTranscriptCollapsedHistory, { turns: [], onShowEarlier: () => {}, onShowAll: () => {},
          historyIncomplete: load.status === "incomplete", historyLoading: load.status === "loading",
          historyOlderRemaining: load.olderRemaining, onRetryHistory: load.retry }),
        ...entries.map((entry) => React.createElement("div", { key: entry.id, "data-message-id": entry.id,
          "data-testid": entry.kind === "user" ? "studio-chat-message-user" : "studio-chat-message-assistant",
          style: { minHeight: 48 } }, entry.body)))),
    React.createElement("div", { ref: scroll.anchorSpacerRef }));
}
createRoot(document.getElementById("root")).render(React.createElement(Probe));
window.__ready = true;
`

async function exerciseMountedOlderPage(t: import("node:test").TestContext, deliverLayoutScroll: boolean) {
  const script = await buildCodevalancheChromiumBundle({
    entry: climbEntry,
    stubsBySpec: { "next/navigation": "exports.useSearchParams = () => new URLSearchParams(window.__route || '');" },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      // Warming neighbours is a separate bounded read and not what this counts.
      "lib/ui/browserTimer": "exports.scheduleCancellableBrowserTimeout = () => () => {};",
      "app/studio/_components/codevalancheStudioConversationData":
        "exports.buildStudioConversationHref = (w, c) => '/studio?workspaceId=' + w + '&conversationId=' + c;",
    },
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { fakeClock: true, viewport: { width: 900, height: 700 } })
  const long = threadOf("long", LONG)
  const reads: Array<{ conversationId: string; before: number; limit: number }> = []
  const held: Route[] = []
  let holdOlder = true
  const answer = (route: Route) => {
    const url = new URL(route.request().url())
    const limit = Number(url.searchParams.get("limit") ?? 120)
    const anchor = url.searchParams.get("beforeEntryId")
    const anchorIndex = anchor ? long.findIndex((entry) => entry.id === anchor) : -1
    const end = anchorIndex >= 0 ? anchorIndex : long.length - Number(url.searchParams.get("before") ?? 0)
    const start = Math.max(0, end - limit)
    return route.fulfill({ contentType: "application/json", body: JSON.stringify({
      ok: true, revision: "rev-long",
      slice: { selectedConversationId: "cwc_long", selectedConversationArchived: false,
        conversationReport: { workspaceId: "cws_a", entries: long.slice(start, end), entryTotal: long.length, entriesTruncated: false },
        agentLoopHistory: [], sourceDecisionDiagnostics: [], startProvenance: null },
      page: { total: long.length, returned: end - start, olderRemaining: start, limit },
    }) })
  }
  await page.route("**/api/codevalanche/workspaces/**", (route) => {
    const url = new URL(route.request().url())
    const before = Number(url.searchParams.get("before") ?? 0)
    reads.push({ conversationId: url.searchParams.get("conversationId") ?? "", before, limit: Number(url.searchParams.get("limit")) })
    if (before > 0 && holdOlder) { held.push(route); return }
    return answer(route)
  })
  type ClimbState = { status: string; olderRemaining: number; count: number; conversationId: string }
  const state = () => page.evaluate(() => (window as unknown as { __state: ClimbState }).__state)
  const settledScroll = () => page.evaluate(async () => {
    const scroller = document.querySelector<HTMLElement>('[data-testid="scroller"]')!
    let previous = scroller.scrollTop
    let stableFrames = 0
    for (let frame = 0; frame < 150; frame++) {
      await new Promise<number>(resolve => requestAnimationFrame(resolve))
      const current = scroller.scrollTop
      stableFrames = current === previous ? stableFrames + 1 : 0
      if (stableFrames === 4) return current
      previous = current
    }
    throw new Error("The transcript never reached a stable scroll position")
  })
  const topVisible = () => page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>('[data-testid="scroller"]')!
    const top = scroller.getBoundingClientRect().top
    for (const element of Array.from(scroller.querySelectorAll<HTMLElement>("[data-message-id]"))) {
      const rect = element.getBoundingClientRect()
      if (rect.bottom > top + 1) return { id: element.dataset.messageId!, offset: rect.top - top }
    }
    return null
  })
  const offsetOf = (id: string) => page.evaluate((messageId) => {
    const scroller = document.querySelector<HTMLElement>('[data-testid="scroller"]')!
    const element = Array.from(scroller.querySelectorAll<HTMLElement>("[data-message-id]")).find((candidate) => candidate.dataset.messageId === messageId)
    return element ? element.getBoundingClientRect().top - scroller.getBoundingClientRect().top : null
  }, id)

  await page.evaluate(deliver => Object.assign(window, { __deliverLayoutScroll: deliver }), deliverLayoutScroll)

  // OPEN: the newest page, scrolled to the newest end, and nothing else.
  await page.evaluate(() => (window as unknown as { __open: (id: string) => void }).__open("cwc_long"))
  await page.waitForFunction(() => (window as unknown as { __state: ClimbState }).__state.count === 120)
  await settledScroll()
  await page.clock.runFor(400)
  assert.deepEqual(reads.map((read) => read.before), [0], "opening reads the newest page only")
  assert.equal((await state()).status, "partial")
  const box = (await page.locator('[data-testid="scroller"]').boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)

  // CLIMB: the wheel, until the reader nears the start of what is on screen.
  for (let step = 0; step < 30 && reads.length < 2; step++) {
    await page.mouse.wheel(0, -1500)
    await settledScroll()
  }
  assert.equal(reads.length, 2, `the climb asked for one older page, saw ${JSON.stringify(reads)}`)
  assert.deepEqual(reads[1], { conversationId: "cwc_long", before: 120, limit: 120 })
  // More of the same climb while that page is out is the same request.
  for (let nudge = 0; nudge < 5; nudge++) {
    await page.mouse.wheel(0, -600)
    await settledScroll()
  }
  await settledScroll()
  assert.equal(reads.length, 2, "one page in flight, never two")
  assert.equal((await state()).status, "loading")
  const loadingLine = page.locator('[data-testid="studio-transcript-history-loading"]')
  assert.equal(await loadingLine.getAttribute("data-loading"), "true")
  assert.equal((await loadingLine.innerText()).trim(), "Loading earlier messages…")

  // DISCONNECT: keep the newest page in place and show that older messages are missing.
  await page.evaluate(() => Object.defineProperty(navigator, "onLine", { value: false, configurable: true }))
  const [interrupted] = held.splice(0)
  assert.ok(interrupted)
  await interrupted.abort("internetdisconnected")
  await page.getByTestId("studio-transcript-history-incomplete").waitFor()
  assert.equal((await state()).count, 120)
  await page.clock.runFor(2_000)
  assert.equal(reads.length, 2, "the failed page does not retry while the browser is offline")

  // RECONNECT: read the same page once and keep the visible copy until it lands.
  const retried = page.waitForRequest(request => new URL(request.url()).searchParams.get("before") === "120")
  await page.evaluate(() => {
    Object.defineProperty(navigator, "onLine", { value: true, configurable: true })
    window.dispatchEvent(new Event("online"))
  })
  await page.waitForFunction(() => (window as unknown as { __state: ClimbState }).__state.status === "loading")
  await retried
  assert.equal((await state()).count, 120)
  assert.deepEqual(reads.slice(1), [
    { conversationId: "cwc_long", before: 120, limit: 120 },
    { conversationId: "cwc_long", before: 120, limit: 120 },
  ])

  // Reconnect changes the status strip before the held page is released.
  const reconnectTop = await settledScroll()
  if (deliverLayoutScroll) {
    const beforeWheel = await topVisible()
    await page.mouse.wheel(0, 600)
    await page.waitForFunction(top => document.querySelector<HTMLElement>("[data-testid=scroller]")!.scrollTop > top, reconnectTop)
    await settledScroll()
    assert.notEqual((await topVisible())?.id, beforeWheel?.id, "the reader moved to another message while the page was held")
    assert.equal(reads.length, 3, "the real wheel did not start a fourth read")
  }

  // LANDING: the page arrives above the reader, who must not move.
  const reading = await topVisible()
  assert.ok(reading, "the reader is on a message")
  holdOlder = false
  await Promise.all(held.splice(0).map(answer))
  await page.waitForFunction(() => (window as unknown as { __state: ClimbState }).__state.count === 240)
  await settledScroll()
  const after = await offsetOf(reading.id)
  assert.ok(after !== null && Math.abs(after - reading.offset) <= 1,
    `the message the reader was on stays put: ${reading.offset}px before, ${after}px after`)
  assert.equal((await loadingLine.innerText()).trim(), "", "the loading line is gone, its space kept")
  assert.equal((await state()).status, "partial")
  // And nothing follows on its own.
  await page.clock.runFor(600)
  assert.equal(reads.length, 3, `only the interrupted page was retried, saw ${JSON.stringify(reads)}`)
  assert.deepEqual(errors, [
    `console: Failed to load resource: net::ERR_INTERNET_DISCONNECTED (${interrupted.request().url()})`,
  ])
}

test("a reader's climb with the mouse wheel reads exactly one more page, shows one quiet line while it is out, and does not move what they are reading", async t => {
  await exerciseMountedOlderPage(t, false)
})

test("a layout scroll before ResizeObserver preserves where the reader scrolled while the older page was held", async t => {
  await exerciseMountedOlderPage(t, true)
})
