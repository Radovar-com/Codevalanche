import { localizedFiles, localizedSource } from "../helpers/localizedTexts.mts"
import { STUDIO_WORKSPACE_RESOURCE_READS } from "../helpers/readCodevalancheStudioResourceEffects.mts"
import {recoverStudioRead,readStudioJson,StudioReadFailure} from '../../app/studio/_components/boot/codevalancheStudioReadRecovery.ts'
import { readConversationSliceResponse } from "../../lib/generated/contracts/workspace-routes/conversation-report.ts"
import assert from "node:assert/strict"
import test from "node:test"
import { createCodevalancheHeldAsks } from "../../lib/client-runtime/codevalancheHeldAsks.ts"
import { readCodevalancheStudioShellSource } from "../helpers/readCodevalancheStudioShellSource.mts"
import { readFileSync } from "node:fs"
import ts from "typescript"
import { createCodevalancheStudioBackgroundReads } from "../../lib/ui/codevalancheStudioBackgroundReads.ts"

import {
  applyStudioConversationSlice,
  buildCodevalancheStudioConversationRevision,
  buildStudioConversationResourceKey,
  createStudioConversationStore,
  isStudioClientConversationSwitchSettled,
  isStudioConversationSliceCacheable,
  measureStudioConversationSliceBytes,
  planStudioConversationPrefetch,
  readStudioConversationSlice,
  rememberStudioConversationSlice,
  resolveStudioClientConversationSwitch,
  STUDIO_CONVERSATION_CACHE_BYTE_BUDGET,
  type StudioConversationPayloadSlice,
  type StudioSelectedWorkspacePayload,
} from "../../app/studio/_components/containers/studioConversationResource.ts"
import { DRAFT_WORKSPACE_CONVERSATION_ID } from "../../lib/codevalanche/workspace/workspaceConversationTypes.ts"

const SUBJECT = { tenantId: "acct-1", userId: "user-1" }

function shellCallback(marker: string, scope: Record<string, unknown>, file = "app/studio/_components/useStudioConversationResourceOwner.ts") {
  const tree = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let callback: ts.Expression | undefined
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ["useCallback", "useEffect"].includes(node.expression.getText(tree))
      && node.arguments[0]?.getText(tree).includes(marker)) callback = node.arguments[0]
    ts.forEachChild(node, visit)
  }
  visit(tree); assert.ok(callback)
  const code = ts.transpileModule(`const callback = ${callback.getText(tree)}`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  return new Function(...Object.keys(scope), `${code}; return callback`)(...Object.values(scope))
}

function rowHandler(name: string, scope: Record<string, unknown>) {
  const file = "app/studio/_components/CodevalancheStudioConversationRow.tsx"
  const tree = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let handler: ts.FunctionDeclaration | undefined
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) handler = node
    ts.forEachChild(node, visit)
  }
  visit(tree); assert.ok(handler)
  const code = ts.transpileModule(handler.getText(tree), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  return new Function(...Object.keys(scope), `${code}; return ${name}`)(...Object.values(scope))
}

test("Back to bare /studio abandons an in-flight client switch and uses the server selection", () => {
  const cancelled: string[] = []
  let clientSwitch: unknown = { workspaceId: "w", fromConversationId: "a", conversationId: "b", key: "b" }
  let pendingSlice: unknown = { conversationId: "b", slice: {} }
  let pendingNavigation: unknown = { workspaceId: "w", conversationId: "b", title: "B" }
  const requestTicket = { current: 3 }
  const effect = shellCallback("const shown = clientConversationSwitch", {
    showsRequestedNewTask: false, serverSelected: { selectedConversationId: "a" }, routeConversationId: null,
    clientConversationSwitch: clientSwitch,
    conversationRequestTicketRef: requestTicket,
    conversationRequestAbortRef: { current: { abort: () => cancelled.push("b") } },
    setClientConversationSwitch: (value: unknown) => { clientSwitch = value },
    setPendingConversationSlice: (value: unknown) => { pendingSlice = value },
    setPendingConversationNavigation: (value: unknown) => { pendingNavigation = value },
  })
  effect()
  assert.equal(clientSwitch, null)
  assert.equal(pendingSlice, null)
  assert.equal(pendingNavigation, null)
  assert.equal(requestTicket.current, 4)
  assert.deepEqual(cancelled, ["b"])
  assert.equal(resolveStudioClientConversationSwitch({
    serverSelected: payload({ conversationId: "a" }),
    clientSwitch: clientSwitch as null,
    pendingSlice: pendingSlice as null,
    store: createStudioConversationStore(),
  }).selected?.selectedConversationId, "a")
})

test("bare /studio with no pending switch leaves the server selection alone", () => {
  let changed = false
  const effect = shellCallback("const shown = clientConversationSwitch", {
    showsRequestedNewTask: false, serverSelected: { selectedConversationId: "a" }, routeConversationId: null,
    clientConversationSwitch: null, pendingConversationSlice: null, pendingConversationNavigation: null,
    setClientConversationSwitch: () => { changed = true },
    setPendingConversationSlice: () => { changed = true },
    setPendingConversationNavigation: () => { changed = true },
  })
  effect()
  assert.equal(changed, false)
})

test("clicking an active-looking row repairs a bare /studio URL", () => {
  const pushed: string[] = []
  const conversation = { id: "b" }
  const handler = rowHandler("handleConversationNavigation", {
    input: { isActive: true, onOpenConversation: () => false },
    // A row outside a project (Projects: a project card's Ctrl/Shift-click selects instead).
    projectSource: null, projectSelect: null,
    conversation, openTarget: conversation, conversationHref: "/studio?workspaceId=w&conversationId=b",
    window: { location: { pathname: "/studio", search: "" } },
    canHandlePrimaryNavigation: () => true,
    startOptimisticConversationNavigation: () => {},
    router: { push: (href: string) => pushed.push(href) },
  })
  let prevented = false
  handler({ preventDefault: () => { prevented = true } })
  assert.equal(prevented, true)
  assert.deepEqual(pushed, ["/studio?workspaceId=w&conversationId=b"])
})

test("the active row leaves its already matching URL alone", () => {
  let navigated = false
  const handler = rowHandler("handleConversationNavigation", {
    input: { isActive: true, onOpenConversation: () => { navigated = true; return true } },
    projectSource: null, projectSelect: null,
    conversation: { id: "b" }, conversationHref: "/studio?workspaceId=w&conversationId=b",
    window: { location: { pathname: "/studio", search: "?workspaceId=w&conversationId=b" } },
    canHandlePrimaryNavigation: () => true,
    startOptimisticConversationNavigation: () => { navigated = true },
    router: { push: () => { navigated = true } },
  })
  handler({ preventDefault: () => { navigated = true } })
  assert.equal(navigated, false)
})

const flushReads = () => new Promise<void>(resolve => setImmediate(resolve))
const sliceInput = { workspaceId: "w", conversationId: "c", key: "key", revision: "r" }
const openSlice = { selectedConversationId: "c", selectedConversationArchived: false, agentLoopHistory: [], startProvenance: null,
  conversationReport: { workspaceId: "w", entries: [], entryTotal: 0 } }
function sliceScope(run: ReturnType<typeof createCodevalancheStudioBackgroundReads>["run"], fetcher: unknown, remember = () => {}) {
  return {
    codevalancheHeldAsks: createCodevalancheHeldAsks(),
    conversationRequestTicketRef: { current: 0 }, conversationRequestAbortRef: { current: null },
    conversationReadsRef: { current: new Map() },
    conversationStoreRef: { current: createStudioConversationStore() }, conversationSubject: SUBJECT,
    rememberStudioConversationSlice: remember, setPendingConversationSlice: () => {},
    setPendingConversationNavigation: () => {}, setClientConversationSwitch: () => {},
    router: { push: () => assert.fail("unexpected fallback") }, buildStudioConversationHref: () => "/conversation",
    readConversationSliceResponse,
    buildStudioConversationSliceUrl: () => "/slice", runCodevalancheStudioBackgroundRead: run, fetch: fetcher, requestRouteWithin: fetcher,
  }
}

test("foreground conversation bypasses the bulk budget while queued prefetch can be cancelled", async () => {
  const budget = createCodevalancheStudioBackgroundReads()
  const releases: (() => void)[] = []
  const blockers = [0, 1].map(() => budget.run(() => new Promise<void>(resolve => releases.push(resolve))))
  await flushReads()
  let fetches = 0
  const request = shellCallback("const ticket = input.prefetch", sliceScope(budget.run, async () => {
    fetches++; return { ok: true, status: 200, json: async () => ({ ok: true, slice: openSlice, revision: "r" }) }
  }))
  const cancel = request({ ...sliceInput, prefetch: true })
  await flushReads()
  const prefetchedEarly = fetches
  request(sliceInput)
  await flushReads()
  const withForeground = fetches
  if (typeof cancel === "function") cancel()
  releases.forEach(release => release())
  await Promise.all(blockers); await flushReads()
  assert.equal(prefetchedEarly, 0)
  assert.equal(withForeground, 1)
  assert.equal(fetches, 1)
  assert.equal(typeof cancel, "function")
})

test("cancelled prefetch retains its slot through body settlement and never warms the cache", async () => {
  const budget = createCodevalancheStudioBackgroundReads()
  let releaseBlocker!: () => void
  const blocker = budget.run(() => new Promise<void>(resolve => { releaseBlocker = resolve }))
  let finishBody!: (value: unknown) => void
  let signal: AbortSignal | undefined
  let remembered = 0
  const request = shellCallback("const ticket = input.prefetch", sliceScope(budget.run, async (_url: string, init: {signal: AbortSignal}) => {
    signal = init.signal
    return { ok: true, status: 200, json: () => new Promise(resolve => { finishBody = resolve }) }
  }, () => { remembered++ }))
  const cancel = request({ ...sliceInput, prefetch: true })
  await flushReads()
  if (typeof cancel === "function") cancel()
  let started = false
  const next = budget.run(async () => { started = true })
  await flushReads()
  const startedBeforeBody = started
  finishBody({ ok: true, slice: openSlice, revision: "r" })
  await next; await flushReads(); releaseBlocker(); await blocker
  assert.equal(signal?.aborted, true)
  assert.equal(startedBeforeBody, false)
  assert.equal(remembered, 0)
})

test("prefetch effect cleanup cancels every already scheduled read", () => {
  let timer!: () => void
  let cancellations = 0
  const effect = shellCallback("const plan = planStudioConversationPrefetch", {
    serverSelected: { workspace: {id: "w"}, selectedConversationId: "c", conversationSummaries: [] },
    conversationSubject: SUBJECT, conversationStoreRef: { current: {} },
    planStudioConversationPrefetch: () => [1, 2, 3].map(i => ({ conversationId: String(i), key: String(i), revision: "r" })),
    buildCodevalancheStudioConversationRevision: () => "r",
    scheduleCancellableBrowserTimeout: (run: () => void) => { timer = run; return () => {} },
    STUDIO_CONVERSATION_PREFETCH_DELAY_MS: 1,
    requestConversationSlice: () => () => { cancellations++ },
  })
  const cleanup = effect(); timer(); cleanup()
  assert.equal(cancellations, 3)
})

test("secondary panels wait for shared admission and cancel before fetch on navigation", async () => {
  const budget = createCodevalancheStudioBackgroundReads()
  const releases: (() => void)[] = []
  const blockers = [0, 1].map(() => budget.run(() => new Promise<void>(resolve => releases.push(resolve))))
  await flushReads()
  let fetches = 0
  let publications = 0
  const effect = shellCallback("const request = panelsRequest", {
    panelsRequest: {identity: "w", url: "/panels"}, resolvedPanels: null, panelsInFlightRef: {current: null},
    // The panels answer is merged into `serverSelected`, so it is a PAYLOAD
    // read: it keeps the two-slot budget this test is about and is deliberately
    // outside the boot barrier (see `runCodevalancheStudioPayloadRead`). Same
    // transport, same admission, different name.
    runCodevalancheStudioPayloadRead: budget.run,
    recoverStudioRead,readStudioJson,StudioReadFailure,
    getFetch: () => async () => { fetches++; return {ok: true, json: async () => ({ok: true, panels: {}})} },
    setResolvedPanels: () => { publications++ },
  }, STUDIO_WORKSPACE_RESOURCE_READS)
  const cleanup = effect(); await flushReads(); cleanup()
  releases.forEach(release => release()); await Promise.all(blockers); await flushReads()
  assert.equal(fetches, 0)
  assert.equal(publications, 0)
})

function payload(input: {
  workspaceId?: string
  conversationId: string
  archived?: boolean
  marker?: string
  filler?: number
}): StudioSelectedWorkspacePayload {
  return {
    workspace: { id: input.workspaceId ?? "cws_a", name: "A", rootDir: "C:/a" },
    conversationSummaries: [],
    selectedConversationId: input.conversationId,
    selectedConversationArchived: input.archived ?? false,
    tree: [],
    selectedPath: "README.md",
    selectedPathRequested: true,
    selectedFileContent: null,
    selectedFileUnsupported: null,
    previewSession: { marker: `preview:${input.marker ?? input.conversationId}` },
    conversationReport: {
      marker: `report:${input.marker ?? input.conversationId}`,
      entries: Array.from({ length: input.filler ?? 1 }, (_, index) => ({ id: `e${index}`, body: "x".repeat(64) })),
    },
    agentLoopHistory: [{ id: `run:${input.conversationId}` }],
    sourceDecisionDiagnostics: [],
    latestReviewCompare: null,
    latestWorkspaceSnapshotId: null,
    latestReviewRunId: null,
    workspaceDurability: null,
    intakeReport: null,
    startProvenance: null,
    activityLedgerReport: { marker: `ledger:${input.marker ?? input.conversationId}` },
    activityLedgerEnabled: true,
    previewInspectorEnabled: true,
    studioModelPreference: null,
  } as unknown as StudioSelectedWorkspacePayload
}

test("a conversation is remembered under its profile, project, thread and revision", () => {
  const store = createStudioConversationStore()
  rememberStudioConversationSlice(store, {
    subject: SUBJECT,
    payload: payload({ conversationId: "cwc_1" }),
    revision: "r1",
  })
  const key = buildStudioConversationResourceKey({
    tenantId: SUBJECT.tenantId,
    userId: SUBJECT.userId,
    workspaceId: "cws_a",
    conversationId: "cwc_1",
    revision: "r1",
  })
  assert.ok(readStudioConversationSlice(store, key))
  // A different profile, project, thread or revision is a different question.
  for (const changed of [
    { ...SUBJECT, tenantId: "acct-2" },
    { ...SUBJECT, userId: "user-2" },
  ]) {
    assert.equal(readStudioConversationSlice(store, buildStudioConversationResourceKey({
      ...changed, workspaceId: "cws_a", conversationId: "cwc_1", revision: "r1",
    })), null)
  }
  assert.equal(readStudioConversationSlice(store, buildStudioConversationResourceKey({
    ...SUBJECT, workspaceId: "cws_a", conversationId: "cwc_1", revision: "r2",
  })), null, "a conversation that has changed is not answered from the old copy")
})

test("the revision follows what the conversation record records about its content", () => {
  const base = { updatedAt: "2026-09-12T10:00:00.000Z", lastActivityOrder: 4, lastRunId: "run-1" }
  assert.equal(
    buildCodevalancheStudioConversationRevision(base),
    buildCodevalancheStudioConversationRevision({ ...base }),
  )
  assert.notEqual(
    buildCodevalancheStudioConversationRevision(base),
    buildCodevalancheStudioConversationRevision({ ...base, lastActivityOrder: 5 }),
  )
  assert.notEqual(
    buildCodevalancheStudioConversationRevision(base),
    buildCodevalancheStudioConversationRevision({ ...base, updatedAt: "2026-09-12T10:00:01.000Z" }),
  )
  assert.equal(buildCodevalancheStudioConversationRevision(null), "absent")
})

test("the cache holds a budget in bytes and evicts the least recently used", () => {
  const store = createStudioConversationStore({ byteBudget: 4096 })
  for (let index = 0; index < 40; index += 1) {
    rememberStudioConversationSlice(store, {
      subject: SUBJECT,
      payload: payload({ conversationId: `cwc_${index}`, filler: 8 }),
      revision: "r1",
    })
  }
  assert.ok(store.bytes <= 4096, `the cache must respect its byte budget, held ${store.bytes}`)
  assert.ok(store.entries.size >= 1, "the budget must not empty the cache entirely")
  assert.ok(store.evictions > 0, "eviction must be recorded, not silent")
  // The newest is kept, the oldest is gone.
  assert.ok(readStudioConversationSlice(store, buildStudioConversationResourceKey({
    ...SUBJECT, workspaceId: "cws_a", conversationId: "cwc_39", revision: "r1",
  })))
  assert.equal(readStudioConversationSlice(store, buildStudioConversationResourceKey({
    ...SUBJECT, workspaceId: "cws_a", conversationId: "cwc_0", revision: "r1",
  })), null)
  // A single slice larger than the whole budget is not cached at all rather
  // than emptying the cache to hold it.
  const big = createStudioConversationStore({ byteBudget: 128 })
  rememberStudioConversationSlice(big, { subject: SUBJECT, payload: payload({ conversationId: "huge", filler: 64 }), revision: "r1" })
  assert.equal(big.entries.size, 0)
  assert.ok(STUDIO_CONVERSATION_CACHE_BYTE_BUDGET > 0)
})

test("reading a remembered conversation makes it the most recently used", () => {
  // The budget here only has to be large enough to hold all three: this test's
  // subject is recency order, not capacity. It was 4096 while an entry was
  // charged in code units and without its key; at real byte cost three entries
  // no longer fit under that, and the test would have been measuring eviction.
  const store = createStudioConversationStore({ byteBudget: 16_384 })
  for (const id of ["a", "b", "c"]) {
    rememberStudioConversationSlice(store, { subject: SUBJECT, payload: payload({ conversationId: id, filler: 8 }), revision: "r1" })
  }
  const keyFor = (id: string) => buildStudioConversationResourceKey({ ...SUBJECT, workspaceId: "cws_a", conversationId: id, revision: "r1" })
  readStudioConversationSlice(store, keyFor("a"))
  assert.deepEqual([...store.entries.keys()].at(-1), keyFor("a"))
})

test("drafts and archived threads keep the server path", () => {
  assert.equal(isStudioConversationSliceCacheable(payload({ conversationId: DRAFT_WORKSPACE_CONVERSATION_ID })), false)
  assert.equal(isStudioConversationSliceCacheable(payload({ conversationId: "cwc_1", archived: true })), false)
  assert.equal(isStudioConversationSliceCacheable(payload({ conversationId: "cwc_1" })), true)
})

test("a remembered conversation is applied over the live workspace payload", () => {
  const store = createStudioConversationStore()
  rememberStudioConversationSlice(store, { subject: SUBJECT, payload: payload({ conversationId: "cwc_1" }), revision: "r1" })

  const live = payload({ conversationId: "cwc_2", marker: "fresh" })
  const resolved = resolveStudioClientConversationSwitch({
    serverSelected: live,
    clientSwitch: { workspaceId: "cws_a", fromConversationId: "cwc_2", conversationId: "cwc_1", key: buildStudioConversationResourceKey({ ...SUBJECT, workspaceId: "cws_a", conversationId: "cwc_1", revision: "r1" }) },
    store,
    pendingSlice: null,
  })
  assert.equal(resolved.active, true)
  assert.equal(resolved.selected?.selectedConversationId, "cwc_1")
  // Conversation-scoped fields travel with the conversation...
  assert.equal((resolved.selected?.conversationReport as { marker: string }).marker, "report:cwc_1")
  assert.equal((resolved.selected?.agentLoopHistory[0] as unknown as { id: string }).id, "run:cwc_1")
  // ...workspace-scoped fields always come from the live payload.
  assert.equal((resolved.selected?.previewSession as unknown as { marker: string }).marker, "preview:fresh")
  assert.equal((resolved.selected?.activityLedgerReport as unknown as { marker: string }).marker, "ledger:fresh")
  assert.equal(resolved.selected?.selectedPathRequested, false)
})

test("a slice fetched for this switch is applied even before it is remembered", () => {
  const store = createStudioConversationStore()
  const live = payload({ conversationId: "cwc_2", marker: "fresh" })
  const slice = applyStudioConversationSlice(payload({ conversationId: "cwc_9", marker: "fetched" }), {
    selectedConversationId: "cwc_9",
    selectedConversationArchived: false,
    conversationReport: { marker: "report:fetched", entries: [] },
    agentLoopHistory: [],
    sourceDecisionDiagnostics: [],
    startProvenance: null,
  } as unknown as StudioConversationPayloadSlice)
  const resolved = resolveStudioClientConversationSwitch({
    serverSelected: live,
    clientSwitch: { workspaceId: "cws_a", fromConversationId: "cwc_2", conversationId: "cwc_9", key: "k" },
    store,
    pendingSlice: { conversationId: "cwc_9", slice: slice as unknown as StudioConversationPayloadSlice },
  })
  assert.equal(resolved.active, true)
  assert.equal(resolved.selected?.selectedConversationId, "cwc_9")
})

test("a switch with nothing to show yet keeps the server payload", () => {
  const store = createStudioConversationStore()
  const live = payload({ conversationId: "cwc_2" })
  const resolved = resolveStudioClientConversationSwitch({
    serverSelected: live,
    clientSwitch: { workspaceId: "cws_a", fromConversationId: "cwc_2", conversationId: "cwc_unknown", key: "missing" },
    store,
    pendingSlice: null,
  })
  assert.equal(resolved.active, false)
  assert.equal(resolved.selected?.selectedConversationId, "cwc_2")
})

test("a payload that no longer shows the conversation the switch started from settles it", () => {
  const clientSwitch = { workspaceId: "cws_a", fromConversationId: "cwc_2", conversationId: "cwc_1", key: "k" }
  assert.equal(isStudioClientConversationSwitchSettled(clientSwitch, payload({ conversationId: "cwc_2" })), false)
  assert.equal(isStudioClientConversationSwitchSettled(clientSwitch, payload({ conversationId: "cwc_1" })), true)
  assert.equal(isStudioClientConversationSwitchSettled(clientSwitch, payload({ conversationId: "cwc_2", workspaceId: "cws_b" })), true)
  assert.equal(isStudioClientConversationSwitchSettled(clientSwitch, null), true)
})

test("prefetch is bounded, skips what is already held and never includes the open thread", () => {
  const store = createStudioConversationStore()
  rememberStudioConversationSlice(store, { subject: SUBJECT, payload: payload({ conversationId: "cwc_2" }), revision: "r2" })
  const conversations = Array.from({ length: 30 }, (_, index) => ({
    id: `cwc_${index}`,
    revision: `r${index}`,
    archived: index === 5,
  }))
  const plan = planStudioConversationPrefetch({
    subject: SUBJECT,
    workspaceId: "cws_a",
    selectedConversationId: "cwc_0",
    conversations,
    store,
    limit: 3,
  })
  assert.equal(plan.length, 3, "prefetch must not walk the whole sidebar")
  assert.ok(!plan.some((entry) => entry.conversationId === "cwc_0"), "the open thread is already here")
  assert.ok(!plan.some((entry) => entry.conversationId === "cwc_2"), "a held conversation is not fetched again")
  assert.ok(!plan.some((entry) => entry.conversationId === "cwc_5"), "archived threads keep the server path")
})

test("a transcript page is counted from the newest end and says what is still behind it", async () => {
  const { sliceStudioConversationEntryPage, CODEVALANCHE_STUDIO_CONVERSATION_PAGE_SIZE } =
    await import("../../app/studio/_components/containers/studioConversationResource.ts")
  const entries = Array.from({ length: 300 }, (_, index) => index)

  const newest = sliceStudioConversationEntryPage(entries, { limit: 120 })
  assert.deepEqual(newest.entries.at(0), 180)
  assert.deepEqual(newest.entries.at(-1), 299, "a page must end at the newest entry")
  assert.deepEqual(
    { total: newest.total, returned: newest.returned, olderRemaining: newest.olderRemaining, limit: newest.limit },
    { total: 300, returned: 120, olderRemaining: 180, limit: 120 },
  )

  // Paging backwards never renumbers what is already on screen.
  const older = sliceStudioConversationEntryPage(entries, { limit: 120, before: 120 })
  assert.deepEqual(older.entries.at(0), 60)
  assert.deepEqual(older.entries.at(-1), 179)
  assert.equal(older.olderRemaining, 60)
  const oldest = sliceStudioConversationEntryPage(entries, { limit: 120, before: 240 })
  assert.deepEqual(oldest.entries, entries.slice(0, 60))
  assert.equal(oldest.olderRemaining, 0, "the last page must declare nothing behind it")

  // A thread shorter than a page is complete, and says so.
  const short = sliceStudioConversationEntryPage(entries.slice(0, 12), { limit: 120 })
  assert.equal(short.returned, 12)
  assert.equal(short.olderRemaining, 0)

  // Nonsense from the query string cannot produce an empty or negative page.
  for (const options of [{ limit: 0 }, { limit: -5 }, { limit: null }, { before: -1 }, { before: 10_000 }]) {
    const guarded = sliceStudioConversationEntryPage(entries, options)
    assert.ok(guarded.limit >= 1)
    assert.ok(guarded.returned >= 0 && guarded.returned <= guarded.limit)
    assert.ok(guarded.olderRemaining >= 0)
  }
  assert.equal(sliceStudioConversationEntryPage(entries, {}).limit, CODEVALANCHE_STUDIO_CONVERSATION_PAGE_SIZE)
  assert.deepEqual(sliceStudioConversationEntryPage([], { limit: 120 }), {
    entries: [], total: 0, returned: 0, olderRemaining: 0, limit: 120,
  })
})

/**
 * REVIEW FINDING 3 — THE CONTRACT UNDER THE PAGED HISTORY LOADER.
 *
 * "After the first 120 entries the whole history is requested immediately; a
 * failure of that load is ignored." These are the pieces that make the other
 * answer possible: a plan that asks for ONE page counted from the newest end, a
 * merge that cannot be fooled by a thread which grew while a page was in flight,
 * a status the reader can be shown, and a backoff that ends.
 */
test("the history plan asks for one bounded page from the newest end, and nothing when the thread is whole", async () => {
  const {
    planStudioConversationHistoryPage,
    CODEVALANCHE_STUDIO_CONVERSATION_PAGE_SIZE,
  } = await import("../../app/studio/_components/containers/studioConversationResource.ts")
  const plan = planStudioConversationHistoryPage({
    workspaceId: "cws_a",
    conversationId: "cwc_a",
    entriesShown: 120,
    entryTotal: 2000,
  })
  assert.ok(plan)
  assert.equal(plan.limit, CODEVALANCHE_STUDIO_CONVERSATION_PAGE_SIZE)
  assert.equal(plan.before, 120)
  assert.equal(plan.olderRemainingAfter, 1760)
  // THE REQUEST THE OLD FOLLOW-UP MADE IS NOT EXPRESSIBLE HERE: the URL carries a
  // page, not the thread.
  assert.match(plan.url, /[?&]limit=120(&|$)/)
  assert.match(plan.url, /[?&]before=120(&|$)/)
  // The last page is short rather than overshooting the end.
  assert.equal(
    planStudioConversationHistoryPage({ workspaceId: "cws_a", conversationId: "cwc_a", entriesShown: 1950, entryTotal: 2000 })?.limit,
    50,
  )
  // A whole thread, and a report that cannot prove it is short, both ask nothing.
  assert.equal(planStudioConversationHistoryPage({ workspaceId: "cws_a", conversationId: "cwc_a", entriesShown: 80, entryTotal: 80 }), null)
  assert.equal(planStudioConversationHistoryPage({ workspaceId: "cws_a", conversationId: "cwc_a", entriesShown: 80, entryTotal: null }), null)
})

test("a history page merges by entry id, and never from another thread or another project", async () => {
  const { mergeStudioConversationHistoryPage } = await import(
    "../../app/studio/_components/containers/studioConversationResource.ts"
  )
  const entry = (id: string, at: string) => ({ id, createdAt: at })
  const startProvenance = { intent: "Keep the project brief", intakeMode: "prompt", sources: [], authority: [] }
  const payload = {
    workspace: { id: "cws_a" },
    selectedConversationId: "cwc_a",
    selectedPathRequested: true,
    startProvenance,
    conversationReport: { entries: [entry("e3", "3"), entry("e4", "4")], entryTotal: 5 },
  } as unknown as Parameters<typeof mergeStudioConversationHistoryPage>[0]
  const pageOf = (input: { workspaceId?: string; conversationId?: string; ids: [string, string][] }) => ({
    workspaceId: input.workspaceId ?? "cws_a",
    conversationId: input.conversationId ?? "cwc_a",
    slice: {
      startProvenance: null,
      conversationReport: { entries: input.ids.map(([id, at]) => entry(id, at)), entryTotal: 5 },
    },
  } as unknown as Parameters<typeof mergeStudioConversationHistoryPage>[1])

  const merged = mergeStudioConversationHistoryPage(payload, pageOf({ ids: [["e1", "1"], ["e2", "2"]] }))
  assert.deepEqual(merged?.conversationReport.entries.map((item: { id: string }) => item.id), ["e1", "e2", "e3", "e4"])
  assert.equal(merged?.startProvenance, startProvenance, "the history page does not own the shell's bootstrap provenance")
  assert.equal(merged?.selectedPathRequested, true, "merging history must not reopen or close a file")
  assert.equal(merged?.conversationReport.entriesTruncated, true, "one entry is still missing and the report says so")

  // A page for another conversation or another project is refused outright.
  assert.equal(mergeStudioConversationHistoryPage(payload, pageOf({ conversationId: "cwc_b", ids: [["x1", "1"], ["x2", "2"]] })), payload)
  assert.equal(mergeStudioConversationHistoryPage(payload, pageOf({ workspaceId: "cws_other", ids: [["x1", "1"], ["x2", "2"]] })), payload)
  // A page that only restates what is on screen — the same page arriving twice
  // after a retry — is not an update and cannot duplicate a turn.
  assert.equal(mergeStudioConversationHistoryPage(payload, pageOf({ ids: [["e3", "3"], ["e4", "4"]] })), payload)
  // Overlap is resolved by id, not by position: the offset a `before` assumes is
  // broken the moment the thread grows at the newest end, which is what a live
  // run does while a page is in flight.
  assert.deepEqual(
    mergeStudioConversationHistoryPage(payload, pageOf({ ids: [["e2", "2"], ["e3", "3"]] }))
      ?.conversationReport.entries.map((item: { id: string }) => item.id),
    ["e2", "e3", "e4"],
  )
})

// History on demand (owner decision, 9 Oct 2026): older entries nobody asked for
// are not "loading" any more — they are simply not read (`partial`). `loading` is
// only the one page a reader's climb has in flight. This replaces "history status
// names the three things the reader can be in, and the backoff ends", whose first
// assertion said that older history existing MEANT it was being loaded.
test("history status names the four things the reader can be in — partial, loading, incomplete, complete — and the backoff ends", async () => {
  const {
    resolveStudioConversationHistoryState,
    nextStudioConversationHistoryRetryDelayMs,
    STUDIO_CONVERSATION_HISTORY_RETRY_BACKOFF_MS,
  } = await import("../../app/studio/_components/containers/studioConversationResource.ts")
  assert.deepEqual(
    resolveStudioConversationHistoryState({ entriesShown: 120, entryTotal: 2000, failed: false }),
    { status: "partial", olderRemaining: 1880 },
    "older history nobody has asked for is not being loaded",
  )
  assert.deepEqual(
    resolveStudioConversationHistoryState({ entriesShown: 120, entryTotal: 2000, failed: false, loading: true }),
    { status: "loading", olderRemaining: 1880 },
  )
  // A failure outranks a page in flight: the reader is told, and offered the retry.
  assert.deepEqual(
    resolveStudioConversationHistoryState({ entriesShown: 120, entryTotal: 2000, failed: true, loading: true }),
    { status: "incomplete", olderRemaining: 1880 },
  )
  assert.deepEqual(
    resolveStudioConversationHistoryState({ entriesShown: 2000, entryTotal: 2000, failed: false, loading: true }),
    { status: "complete", olderRemaining: 0 },
  )
  // THE STATE THE APP COULD NOT EXPRESS: older entries exist, they are not
  // loaded, and the last attempt to load them failed.
  assert.deepEqual(
    resolveStudioConversationHistoryState({ entriesShown: 120, entryTotal: 2000, failed: true }),
    { status: "incomplete", olderRemaining: 1880 },
  )
  assert.deepEqual(
    resolveStudioConversationHistoryState({ entriesShown: 2000, entryTotal: 2000, failed: true }),
    { status: "complete", olderRemaining: 0 },
  )
  // A report that never claimed to be short says nothing at all.
  assert.deepEqual(
    resolveStudioConversationHistoryState({ entriesShown: 80, entryTotal: null, failed: true }),
    { status: "complete", olderRemaining: 0 },
  )
  // Bounded: the automatic schedule is spent and the manual retry is what is left.
  const delays = [1, 2, 3, 4, 5].map((failures) => nextStudioConversationHistoryRetryDelayMs(failures))
  assert.deepEqual(delays, [...STUDIO_CONVERSATION_HISTORY_RETRY_BACKOFF_MS, null, null])
  assert.ok(STUDIO_CONVERSATION_HISTORY_RETRY_BACKOFF_MS.every((delay, index, all) => index === 0 || delay > all[index - 1]))
})

test("the transcript offers a retry for history that is missing, localized in every bundle", async () => {
  const { readFile, readdir } = await import("node:fs/promises")
  const transcript = await readFile("app/studio/_components/transcript/CodevalancheStudioTranscriptCollapsedHistory.tsx", "utf8")
  // History that is NOT LOADED is a different statement from history that is not
  // rendered, and the control says which one it is.
  assert.match(transcript, /data-testid="studio-transcript-history-incomplete"/)
  assert.match(transcript, /data-testid="studio-transcript-history-retry"/)
  assert.match(transcript, /studio\.core\.olderMessagesNotLoaded/)
  const shell = readCodevalancheStudioShellSource()
  const owner = await readFile("app/studio/_components/useStudioConversationResourceOwner.ts", "utf8")
  assert.match(shell, /historyIncomplete=\{conversationHistoryLoad\.status === "incomplete"\}/)
  assert.match(shell, /onRetryHistory=\{conversationHistoryLoad\.retry\}/)
  // And the request the review named is gone: the rest of a thread is reached
  // only through the paged loader. (The string still appears in the comment that
  // records what was removed, so the check is on the CALL, not on the text.)
  assert.match(owner, /useStudioConversationHistory\(\{/)
  assert.doesNotMatch(owner, /^\s*limit: result\.page\.total,?\s*$/m)
  // History on demand (9 Oct 2026): the page a reader's climb asks for is shown
  // as one quiet line, and the climb reaches the loader through the scroll owner.
  assert.match(transcript, /data-testid="studio-transcript-history-loading"/)
  assert.match(transcript, /studio\.core\.loadingEarlierMessages/)
  assert.match(shell, /historyLoading=\{conversationHistoryLoad\.status === "loading"\}/)
  assert.match(shell, /onRequestOlderHistory=\{conversationHistoryLoad\.requestOlder\}/)
  const bundles = localizedFiles("Studio")
  assert.ok(bundles.length >= 17, `expected every studio bundle, saw ${bundles.length}`)
  for (const bundle of bundles) {
    const source = localizedSource(`${bundle}`)
    assert.match(source, /"studio\.core\.olderMessagesNotLoaded":\s*"[^"]+"/, bundle)
    assert.match(source, /"studio\.core\.loadingEarlierMessages":\s*"[^"]+"/, bundle)
  }
})

/**
 * P2 (2026-09-12), units audit: the budget is declared in BYTES and was
 * enforced against a CHARACTER count.
 *
 * `measureStudioConversationSliceBytes` returned `JSON.stringify(slice).length`
 * — UTF-16 code units. V8 holds a string with non-Latin-1 content at two bytes
 * per code unit, so the "8 MiB" ceiling admitted up to 16 MiB of string data
 * plus the keys, which were not counted at all. The repository's own index
 * estimator already does this correctly
 * (`codevalancheAgentDurableEventLogIndex.ts:579`: `runId.length * 2 + 64`), so
 * this is a defect and not a convention.
 *
 * The declared figure does not move. What moves is that it now means what it
 * says: a budget nobody could convert into bytes cannot be added to the other
 * three in a combined total, which is the whole of criterion P2.
 */
test("the slice measure is bytes, not code units, and the key counts", () => {
  // Two code units per character, so a pure-ASCII slice already costs twice
  // what `.length` reported.
  const slice = {
    selectedConversationId: "cwc_units",
    selectedConversationArchived: false,
    conversationReport: { body: "abcd" },
    agentLoopHistory: null,
    sourceDecisionDiagnostics: null,
    startProvenance: null,
  } as never
  const serialized = JSON.stringify(slice) as string
  assert.equal(measureStudioConversationSliceBytes(slice), serialized.length * 2)

  // And the entry's own key is resident for exactly as long as the entry is.
  const store = createStudioConversationStore()
  rememberStudioConversationSlice(store, {
    subject: { tenantId: "t", userId: "u" },
    payload: { workspace: { id: "w" }, selectedConversationId: "cwc_units", selectedConversationArchived: false } as never,
    revision: "r",
    slice,
  })
  const [key] = [...store.entries.keys()]
  const [entry] = [...store.entries.values()]
  assert.equal(entry.bytes, serialized.length * 2 + key.length * 2 + 64)
  assert.equal(store.bytes, entry.bytes)
})
