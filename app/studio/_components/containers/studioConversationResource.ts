import type { StudioComposerDraftStorageSubject } from "./studioComposerDraftStorage.ts"
import type { CodevalancheStudioShellProps } from "../codevalancheStudioShellProps"
import type { CodevalancheWorkspaceConversationSlicePayload } from "../../../../lib/codevalanche/workspace/workspaceConversationSliceTypes.ts"
import { DRAFT_WORKSPACE_CONVERSATION_ID, isDraftWorkspaceConversationId } from "../../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { resolveWorkspaceConversationEntryPageWindow } from "../../../../lib/codevalanche/workspace/workspaceConversationEntryBound.ts"
import { codevalancheReadWorkspaceConversationPath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

/**
 * The conversation as a client resource (Lot 3, steps 3, 5 and 6).
 *
 * This replaces the shell's older switch cache, which remembered the
 * conversation slice of payloads the server had already handed it, keyed by
 * `workspaceId::conversationId` and capped at twelve entries regardless of
 * their size. It could only make a SECOND visit fast, it could not tell a
 * conversation that had since changed from one that had not, and it did not
 * know how much memory it was holding.
 *
 * What is here instead:
 *
 * - one key per profile, project, conversation AND content revision, so the
 *   answer for one account is never shown to another and a thread that has
 *   moved on is re-read rather than replayed from an old copy;
 * - a budget in BYTES with least-recently-used eviction and counters, so a
 *   long history is not bought with unbounded memory;
 * - a slice that can be FETCHED for a conversation that was never opened
 *   (`/conversation?slice=1`), so a first visit no longer costs a whole
 *   /studio document render;
 * - a bounded, skippable prefetch plan, so warming a few likely destinations
 *   never turns into reading the entire sidebar.
 *
 * Kept pure (no React, no browser globals, no fetch) so the contract is tested
 * in the node harness; the shell supplies the store, the state and the router.
 */
export type StudioSelectedWorkspacePayload = NonNullable<CodevalancheStudioShellProps["selected"]>

type StudioConversationPayloadSlice = Pick<
  CodevalancheWorkspaceConversationSlicePayload,
  | "selectedConversationId"
  | "selectedConversationArchived"
  | "conversationReport"
  | "agentLoopHistory"
> & Pick<StudioSelectedWorkspacePayload, "startProvenance">

export type { StudioConversationPayloadSlice }

export type StudioClientConversationSwitch = {
  workspaceId: string
  /** The conversation the server payload showed when the switch was made. */
  fromConversationId: string
  conversationId: string
  /** The resource key the switch expects to be answered from. */
  key: string
}

/**
 * How much of the transcript one page of the conversation resource carries.
 * The rest of the history stays on disk and is asked for by paging backwards,
 * one page each time the reader climbs to the start of what is on screen (on
 * demand, 9 Oct 2026). Nothing is deleted: conversation search reads every
 * message body on the server, and select-all/find in the transcript ask for the
 * rest of the thread explicitly (`useStudioConversationHistory.requestWhole`).
 */
export const CODEVALANCHE_STUDIO_CONVERSATION_PAGE_SIZE = 120

/**
 * The resident budget for remembered conversations, in REAL BYTES.
 *
 * Eight mebibytes. Past that the least recently used entries go, and their
 * content is re-read on demand; nothing is deleted and nothing is hidden from
 * copy, search or export.
 *
 * UNITS (P2, 2026-09-12). This number used to be enforced against
 * `JSON.stringify(slice).length`, a count of UTF-16 CODE UNITS, while its name
 * and this comment said bytes. V8 holds a two-byte string at two bytes per code
 * unit, so "8 MiB" admitted up to 16 MiB of string data, plus the keys, which
 * were not counted at all. A ceiling nobody can convert into bytes cannot be
 * added to the journal's 128 MiB, the memo's 4 MiB and the speech engine's
 * residency to make a total, which is what criterion P2 asks for. The figure is
 * unchanged; the accounting under it is now convertible.
 */
export const STUDIO_CONVERSATION_CACHE_BYTE_BUDGET = 8 * 1024 * 1024

/**
 * What one Map entry costs beyond its string payloads: the entry object, the
 * bucket and the number field. The same flat allowance the journal's index
 * estimator uses (`codevalancheAgentDurableEventLogIndex.ts:579`), so the two
 * budgets are expressed on one convention.
 */
const STUDIO_CONVERSATION_CACHE_ENTRY_OVERHEAD_BYTES = 64

/** UTF-16 code units are two bytes each in a V8 two-byte string. */
const BYTES_PER_CODE_UNIT = 2

export function createStudioConversationStore(options: { byteBudget?: number } = {}) {
  return {
    // Insertion order puts the least recently used entry first.
    entries: new Map<string, { slice: StudioConversationPayloadSlice; bytes: number }>(),
    byteBudget: Math.max(1, options.byteBudget ?? STUDIO_CONVERSATION_CACHE_BYTE_BUDGET),
    bytes: 0,
    hits: 0,
    misses: 0,
    evictions: 0,
  }
}

type StudioConversationStore = ReturnType<typeof createStudioConversationStore>

/**
 * What the conversation's own record says about its content.
 *
 * One definition, in `lib`, because the SERVER now needs it too: a page carries
 * the revision it was cut from. Re-exported here under its original name so
 * every existing caller is unchanged.
 */
import { buildCodevalancheStudioConversationRevision } from "../../../../lib/codevalanche/workspace/workspaceConversationRevision.ts"
export { buildCodevalancheStudioConversationRevision }

export function buildStudioConversationResourceKey(input: StudioComposerDraftStorageSubject & {
  workspaceId: string
  conversationId: string
  revision: string
}): string {
  return [input.tenantId, input.userId, input.workspaceId, input.conversationId, input.revision].join("::")
}

/**
 * A draft has a synthetic report and no row to return to; an archived
 * conversation is opened by name outside the live list every downstream
 * surface reads. Both keep the server path.
 */
export function isStudioConversationSliceCacheable(payload: StudioSelectedWorkspacePayload): boolean {
  return !isDraftWorkspaceConversationId(payload.selectedConversationId) && !payload.selectedConversationArchived
}

function sliceOf(payload: StudioSelectedWorkspacePayload): StudioConversationPayloadSlice {
  return {
    selectedConversationId: payload.selectedConversationId,
    selectedConversationArchived: payload.selectedConversationArchived,
    conversationReport: payload.conversationReport,
    agentLoopHistory: payload.agentLoopHistory,
    startProvenance: payload.startProvenance,
  }
}

/**
 * An approximate resident size, IN BYTES.
 *
 * Measuring the serialized form is the only portable way to bound a heap of
 * plain JSON in a browser. The serialized LENGTH is a count of UTF-16 code
 * units, so it is converted at two bytes each — the same conversion the
 * journal's index estimator applies. It still UNDERCOUNTS the parsed object
 * graph the cache actually holds (every object header, every property slot),
 * so the real residency is somewhat above the budget rather than below it. That
 * is stated here rather than hidden, and the same convention is on both sides
 * of any before/after comparison.
 */
export function measureStudioConversationSliceBytes(slice: StudioConversationPayloadSlice): number {
  try {
    return (JSON.stringify(slice)?.length ?? 0) * BYTES_PER_CODE_UNIT
  } catch {
    // A slice that cannot be serialized is not cacheable at any size.
    return Number.MAX_SAFE_INTEGER
  }
}

function isStudioConversationTailCompatible(
  existing: Pick<StudioConversationPayloadSlice, "conversationReport">,
  incoming: Pick<StudioConversationPayloadSlice, "conversationReport">,
): boolean {
  const existingEntries = existing.conversationReport?.entries ?? []
  const incomingEntries = incoming.conversationReport?.entries ?? []
  if (incomingEntries.length === 0 || existingEntries.length <= incomingEntries.length) return false
  const existingTotal = existing.conversationReport?.entryTotal
  const incomingTotal = incoming.conversationReport?.entryTotal
  if (typeof existingTotal === "number" && typeof incomingTotal === "number" && existingTotal !== incomingTotal) {
    return false
  }
  const offset = existingEntries.length - incomingEntries.length
  for (let i = 0; i < incomingEntries.length; i += 1) {
    const a = existingEntries[offset + i]
    const b = incomingEntries[i]
    if (!a || !b || a.id !== b.id || a.body !== b.body) return false
  }
  return true
}

/** Records a conversation slice; oldest entries go first when the budget is exceeded. */
export function rememberStudioConversationSlice(
  store: StudioConversationStore,
  input: {
    subject: StudioComposerDraftStorageSubject
    payload: StudioSelectedWorkspacePayload
    revision: string
    slice?: StudioConversationPayloadSlice
  },
): void {
  if (!input.slice && !isStudioConversationSliceCacheable(input.payload)) return
  const slice = input.slice ?? sliceOf(input.payload)
  const key = buildStudioConversationResourceKey({
    tenantId: input.subject.tenantId,
    userId: input.subject.userId,
    workspaceId: input.payload.workspace.id,
    conversationId: slice.selectedConversationId,
    revision: input.revision,
  })
  const existing = store.entries.get(key)
  // Never downgrade a longer already-loaded slice at the exact same revision
  // when a bounded initial page (e.g. newest 80) arrives for the identical tail.
  if (existing && isStudioConversationTailCompatible(existing.slice, slice)) {
    store.entries.delete(key)
    store.entries.set(key, existing)
    return
  }
  // The key is resident for exactly as long as its entry — it is the Map's own
  // key — so it is charged with it. On a short slice the key (profile, project,
  // thread and revision) is not a rounding error.
  const bytes = measureStudioConversationSliceBytes(slice)
    + key.length * BYTES_PER_CODE_UNIT
    + STUDIO_CONVERSATION_CACHE_ENTRY_OVERHEAD_BYTES
  if (existing) {
    store.bytes -= existing.bytes
    store.entries.delete(key)
  }
  // One conversation larger than the whole budget is not worth emptying the
  // cache for: it is read on demand instead.
  if (bytes > store.byteBudget) return
  store.entries.set(key, { slice, bytes })
  store.bytes += bytes
  evictStudioConversationSlices(store)
}

/**
 * Re-applies already-loaded older pages from the bounded store when returning
 * to the exact same `(subject, workspace, conversation, revision)` whose tail
 * matches the fresh server payload. Never mixes incompatible revisions.
 */
export function restoreRememberedStudioConversationHistory(
  payload: StudioSelectedWorkspacePayload | null,
  store: StudioConversationStore,
  key: string,
): StudioSelectedWorkspacePayload | null {
  if (!payload || !isStudioConversationSliceCacheable(payload)) return payload
  const entry = store.entries.get(key)
  if (!entry || !isStudioConversationTailCompatible(entry.slice, payload)) return payload
  const slice = readStudioConversationSlice(store, key)
  if (!slice) return payload
  return applyStudioConversationHistoryCompletion(payload, {
    workspaceId: payload.workspace.id,
    conversationId: payload.selectedConversationId,
    slice,
  })
}

function evictStudioConversationSlices(store: StudioConversationStore): void {
  while (store.bytes > store.byteBudget && store.entries.size > 0) {
    const oldest = store.entries.keys().next().value
    if (oldest === undefined) break
    const entry = store.entries.get(oldest)
    store.entries.delete(oldest)
    store.bytes -= entry?.bytes ?? 0
    store.evictions += 1
  }
  if (store.entries.size === 0) store.bytes = 0
}

/** Reads a remembered conversation and marks it most recently used. */
export function readStudioConversationSlice(
  store: StudioConversationStore,
  key: string,
): StudioConversationPayloadSlice | null {
  const entry = store.entries.get(key)
  if (!entry) {
    store.misses += 1
    return null
  }
  store.hits += 1
  store.entries.delete(key)
  store.entries.set(key, entry)
  return entry.slice
}

/** The live workspace payload wearing a remembered conversation. */
export function applyStudioConversationSlice(
  payload: StudioSelectedWorkspacePayload,
  slice: StudioConversationPayloadSlice,
): StudioSelectedWorkspacePayload {
  return {
    ...payload,
    ...slice,
    // A conversation href carries no ?path=, so the Files panel returns to its
    // empty state exactly as it would after the server navigation.
    selectedPathRequested: false,
  }
}

/**
 * New task in the project on screen. It has no history to wait for, so the
 * window can show it before the server answers; the answer then replaces an
 * equal, equally empty conversation.
 */
export function buildStudioNewTaskSelection(
  payload: StudioSelectedWorkspacePayload,
): StudioSelectedWorkspacePayload {
  if (isDraftWorkspaceConversationId(payload.selectedConversationId)) return payload
  const { workspace } = payload
  return applyStudioConversationSlice(payload, {
    selectedConversationId: DRAFT_WORKSPACE_CONVERSATION_ID,
    selectedConversationArchived: false,
    conversationReport: {
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      templateId: workspace.templateId,
      readinessStatus: "warn",
      entries: [],
      promptPresets: payload.conversationReport?.promptPresets ?? [],
      generatedAt: payload.conversationReport?.generatedAt ?? workspace.updatedAt,
    },
    agentLoopHistory: [],
    startProvenance: null,
  })
}

/** New task asked for in this window, shown from the press on. */
export type StudioRequestedNewTask = {
  workspaceId: string
  /** The address at the press. Until it moves, the route is only late. */
  address: string
}

/**
 * Whether the window still shows the New task the person asked for.
 *
 * The press is the authority, not the route: the address, the params and the
 * server's answer all arrive later, in any order, and each of them can still
 * name the conversation the person has just left. The request ends when New
 * task itself has been answered, or when the address moved on to a
 * conversation the window can show.
 */
export function resolveStudioRequestedNewTask(input: {
  requested: StudioRequestedNewTask
  /** New task's own address was reached since the press. */
  reached: boolean
  serverSelected: StudioSelectedWorkspacePayload | null
  routeConversationId: string | null
  address: string
}): "show" | "answered" | "left" {
  const { requested, serverSelected, routeConversationId } = input
  if (!serverSelected || serverSelected.workspace.id !== requested.workspaceId) return "left"
  // The address moves before the params do: until both name the same place, the route is still on its way.
  const addressConversationId = new URLSearchParams(input.address).get("conversationId")
  if (addressConversationId !== routeConversationId) return "show"
  if (isDraftWorkspaceConversationId(routeConversationId)) {
    return isDraftWorkspaceConversationId(serverSelected.selectedConversationId) ? "answered" : "show"
  }
  if (!input.reached && input.address === requested.address) return "show"
  if (!routeConversationId || serverSelected.selectedConversationId === routeConversationId) return "left"
  // A conversation just made from this New task is not listed yet: the page it
  // was sent from stays until that conversation's own answer is here.
  return serverSelected.conversationSummaries.some((row) => row.id === routeConversationId) ? "left" : "show"
}

/**
 * What the shell should render while a client-side switch is in flight.
 *
 * Active only while the server payload still shows the conversation the switch
 * started from, in the same workspace: any other payload (a revalidation
 * landing on the target, a navigation elsewhere, a project change) is newer
 * than the switch and wins. A stale refresh that still carries the FROM
 * conversation keeps the switch, which is what stops the panel from snapping
 * back to the old thread.
 *
 * `pendingSlice` is the answer of a conversation the shell has just FETCHED
 * and not yet had a chance to remember. It is applied only when it is the
 * conversation this switch asked for: a slice that arrives for a conversation
 * the user has already left cannot publish over the one on screen.
 */
export function resolveStudioClientConversationSwitch(input: {
  serverSelected: StudioSelectedWorkspacePayload | null
  clientSwitch: StudioClientConversationSwitch | null
  store: StudioConversationStore
  pendingSlice: { conversationId: string; slice: StudioConversationPayloadSlice } | null
}): { selected: StudioSelectedWorkspacePayload | null; active: boolean } {
  const { serverSelected, clientSwitch } = input
  if (!serverSelected || !clientSwitch) return { selected: serverSelected, active: false }
  if (
    serverSelected.workspace.id !== clientSwitch.workspaceId
    || serverSelected.selectedConversationId !== clientSwitch.fromConversationId
  ) {
    return { selected: serverSelected, active: false }
  }
  const pending = input.pendingSlice?.conversationId === clientSwitch.conversationId
    ? input.pendingSlice.slice
    : null
  const slice = pending ?? readStudioConversationSlice(input.store, clientSwitch.key)
  if (!slice) return { selected: serverSelected, active: false }
  return { selected: applyStudioConversationSlice(serverSelected, slice), active: true }
}

/** True when a server payload has superseded the switch and it can be dropped. */
export function isStudioClientConversationSwitchSettled(
  clientSwitch: StudioClientConversationSwitch,
  payload: StudioSelectedWorkspacePayload | null,
): boolean {
  if (!payload) return true
  if (payload.workspace.id !== clientSwitch.workspaceId) return true
  if (payload.selectedConversationId !== clientSwitch.fromConversationId) return true
  if (clientSwitch.conversationId === clientSwitch.fromConversationId) {
    const summary = payload.conversationSummaries.find((row) => row.id === payload.selectedConversationId)
    const payloadRevision = buildCodevalancheStudioConversationRevision(summary)
    return clientSwitch.key.endsWith(`::${clientSwitch.workspaceId}::${clientSwitch.conversationId}::${payloadRevision}`)
  }
  return false
}

const STUDIO_CONVERSATION_PREFETCH_LIMIT = 3

/**
 * Warming waits for the conversation the reader actually asked for to be on
 * screen and settled. A prefetch that races the open thread would be buying
 * the second click with the first one's latency.
 */
export const STUDIO_CONVERSATION_PREFETCH_DELAY_MS = 1500

/**
 * The few destinations worth warming, in sidebar order: the rows next to the
 * one that is open. Bounded, and it never asks for something already held, the
 * conversation on screen, a draft or an archived thread — so a project with
 * three hundred conversations still costs at most `limit` small reads, and a
 * cancelled prefetch leaves nothing behind.
 */
export function planStudioConversationPrefetch(input: {
  subject: StudioComposerDraftStorageSubject
  workspaceId: string
  selectedConversationId: string
  conversations: readonly { id: string; revision: string; archived?: boolean }[]
  store: StudioConversationStore
  limit?: number
}): { conversationId: string; key: string; revision: string }[] {
  const limit = Math.max(0, input.limit ?? STUDIO_CONVERSATION_PREFETCH_LIMIT)
  const plan: { conversationId: string; key: string; revision: string }[] = []
  for (const conversation of input.conversations) {
    if (plan.length >= limit) break
    if (conversation.archived) continue
    if (conversation.id === input.selectedConversationId) continue
    if (isDraftWorkspaceConversationId(conversation.id)) continue
    const key = buildStudioConversationResourceKey({
      tenantId: input.subject.tenantId,
      userId: input.subject.userId,
      workspaceId: input.workspaceId,
      conversationId: conversation.id,
      revision: conversation.revision,
    })
    // A held conversation is skipped WITHOUT counting as a miss: warming is
    // not a reason to move an entry to the front of the eviction queue.
    if (input.store.entries.has(key)) continue
    plan.push({ conversationId: conversation.id, key, revision: conversation.revision })
  }
  return plan
}

/**
 * One page of a transcript, counted from the NEWEST end.
 *
 * `before` is the number of entries already shown from that end, so paging
 * backwards never renumbers what the reader is looking at, and `olderRemaining`
 * says how much history is still on disk behind this page. A page is never
 * presented as the whole thread: the caller either follows it with the rest or
 * shows the remaining count.
 */
export function sliceStudioConversationEntryPage<Entry>(
  entries: readonly Entry[],
  options: { limit?: number | null; before?: number | null } = {},
): { entries: Entry[]; total: number; returned: number; olderRemaining: number; limit: number } {
  const total = entries.length
  // The arithmetic lives in `lib` because the SERVER counts pages the same way
  // now: it resolves this interval before it hydrates anything, so the entries
  // outside the page are never built. Two copies of this would eventually cut
  // two different pages from the same request.
  const window = resolveWorkspaceConversationEntryPageWindow(total, {
    limit: options.limit,
    before: options.before,
    defaultLimit: CODEVALANCHE_STUDIO_CONVERSATION_PAGE_SIZE,
  })
  const page = entries.slice(window.start, window.end)
  return { entries: page, total, returned: page.length, olderRemaining: window.olderRemaining, limit: window.limit }
}

/** A conversation whose whole history has been read back for the shell. */
export type StudioConversationCompletedHistory = {
  workspaceId: string
  conversationId: string
  slice: StudioConversationPayloadSlice
}

/**
 * Adds only history older than the fresh payload's authoritative newest window.
 * A missing overlap keeps the payload's declared gap so the pager reads again.
 */
export function applyStudioConversationHistoryCompletion(
  payload: StudioSelectedWorkspacePayload | null,
  completed: StudioConversationCompletedHistory | null,
): StudioSelectedWorkspacePayload | null {
  if (!payload || !completed) return payload
  if (completed.workspaceId !== payload.workspace.id) return payload
  if (completed.conversationId !== payload.selectedConversationId) return payload
  const fresh = payload.conversationReport?.entries ?? []
  const held = completed.slice.conversationReport?.entries ?? []
  if (fresh.length === 0 || held.length <= fresh.length) return payload
  const anchor = held.findIndex(entry => entry.id === fresh[0].id)
  if (anchor <= 0) return payload
  const freshIds = new Set(fresh.map(entry => entry.id))
  const older = held.slice(0, anchor).filter(entry => !freshIds.has(entry.id))
  const entries = [...older, ...fresh]
  const declaredTotal = payload.conversationReport.entryTotal
  // A smaller canonical total also proves that an older held entry disappeared.
  // Its location is unknown, so reread instead of retaining the deleted entry.
  if (typeof declaredTotal === "number" && entries.length > declaredTotal) return payload
  const entryTotal = Math.max(entries.length, typeof declaredTotal === "number" ? declaredTotal : 0)
  return {
    ...payload,
    conversationReport: { ...payload.conversationReport, entries, entryTotal, entriesTruncated: entries.length < entryTotal },
  }
}

/**
 * The ceiling on a single history-completion read.
 *
 * Completion exists so a bounded report is never shown as a whole thread, but a
 * thread of any length is still one request, and one request has to end. Ten
 * thousand entries is far past anything the product can produce today (the
 * message ledger retains one thousand per project) and still a finite read.
 */
export const STUDIO_CONVERSATION_HISTORY_COMPLETION_MAX_ENTRIES = 10_000

/**
 * What to ask for when a report carries fewer entries than the thread has.
 *
 * The studio DOCUMENT keeps the eighty-entry display bound, so a direct URL, a
 * refresh and a Back carry fewer entries than the thread has. This plan was the
 * shell's way of making every such payload whole at once.
 *
 * HISTORY ON DEMAND (owner decision, 9 Oct 2026): the shell no longer completes
 * a short payload by itself — not in one read, and not page after page. Older
 * history is read only when the reader climbs toward the start of the transcript
 * (`useStudioConversationHistory.requestOlder`), or when the reader asks for the
 * whole thread (select-all, find: `requestWhole`). This plan stays as the
 * one-request reach for a caller that genuinely needs the entire thread.
 *
 * Returns null when there is nothing to complete, INCLUDING when the report
 * predates `entryTotal`: a report that cannot prove it is short must not cause a
 * second read of every conversation on every navigation.
 */
export function planStudioConversationHistoryCompletion(input: {
  workspaceId: string
  conversationId: string
  entriesShown: number
  entryTotal: number | null | undefined
}): { url: string; limit: number; boundedByCompletionCeiling: boolean } | null {
  const entryTotal = input.entryTotal
  if (typeof entryTotal !== "number" || !Number.isFinite(entryTotal)) return null
  if (entryTotal <= input.entriesShown) return null
  const limit = Math.min(Math.floor(entryTotal), STUDIO_CONVERSATION_HISTORY_COMPLETION_MAX_ENTRIES)
  return {
    url: buildStudioConversationSliceUrl({
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      limit,
    }),
    limit,
    boundedByCompletionCeiling: limit < Math.floor(entryTotal),
  }
}

/** The URL of one page of a conversation, newest entries first. */
export function buildStudioConversationSliceUrl(input: {
  workspaceId: string
  conversationId: string
  limit?: number
  before?: number
  /**
   * The oldest entry already on screen. The server ends the page immediately
   * before it, so a thread that appends, regenerates a turn or compacts older
   * entries between two pages cannot make the next page skip what was never
   * shown — which an offset alone cannot promise. The timestamp travels with it
   * as the fallback for an entry that is no longer in the thread.
   */
  beforeEntryId?: string | null
  beforeEntryCreatedAt?: string | null
  /** The revision the reader is paging from, so the answer can say it moved. */
  ifRevision?: string | null
}): string {
  const params = new URLSearchParams({ slice: "1", conversationId: input.conversationId })
  params.set("limit", String(input.limit ?? CODEVALANCHE_STUDIO_CONVERSATION_PAGE_SIZE))
  if (input.before) params.set("before", String(input.before))
  if (input.beforeEntryId) params.set("beforeEntryId", input.beforeEntryId)
  if (input.beforeEntryCreatedAt) params.set("beforeCreatedAt", input.beforeEntryCreatedAt)
  if (input.ifRevision) params.set("ifRevision", input.ifRevision)
  return `${codevalancheReadWorkspaceConversationPath(input.workspaceId)}?${params.toString()}`
}

/**
 * PAGING BACKWARDS THROUGH A THREAD, ONE PAGE AT A TIME (review finding 3).
 *
 * "After the first 120 entries the whole history is requested immediately; a
 * failure of that load is ignored."
 *
 * Both halves were true. The follow-up asked for `limit: page.total` — the entire
 * thread in ONE request, which for the owner's two-thousand-entry conversations
 * is the read the first page exists to avoid, issued a few milliseconds after it;
 * and both the follow-up and the completion swallowed their failures in an empty
 * `() => {}`, so a thread that lost its history said nothing and looked short.
 *
 * What replaces it: one bounded page per request, counted from the newest end,
 * each of which can be abandoned when the reader leaves; a failure that is
 * VISIBLE (`incomplete`) and retried with bounded backoff rather than forever;
 * and nothing published unless it belongs to the thread on screen.
 *
 * ON DEMAND (owner decision, 9 Oct 2026). Those pages used to follow one another
 * on their own until the thread was whole: a 10 000-entry conversation cost 84
 * reads and all 10 000 entries in memory before anybody scrolled. A page is now
 * read only when the reader climbs to the start of what is on screen, one page
 * per climb, never two in flight.
 *
 * A reader who needs the WHOLE thread at once (select-all, find in the
 * transcript) asks for it explicitly: one read of everything older, bounded by
 * `STUDIO_CONVERSATION_HISTORY_COMPLETION_MAX_ENTRIES`, never a walk of pages.
 * This is the incremental path the reader's transcript uses.
 */
export const STUDIO_CONVERSATION_HISTORY_RETRY_BACKOFF_MS = [600, 1_800, 5_400] as const

/**
 * The NEXT page to read, or null when the thread on screen is already whole.
 *
 * Returns null when the report cannot prove it is short (`entryTotal` absent, as
 * on a report serialized before the field existed): a report that cannot prove it
 * is short must not cause a second read of every conversation on every
 * navigation, which is the rule `planStudioConversationHistoryCompletion` already
 * states.
 */
export function planStudioConversationHistoryPage(input: {
  workspaceId: string
  conversationId: string
  entriesShown: number
  entryTotal: number | null | undefined
  pageSize?: number
  /** The oldest entry on screen, which anchors this page's older edge. */
  oldestEntryId?: string | null
  oldestEntryCreatedAt?: string | null
  /** The revision the entries on screen were cut from. */
  revision?: string | null
}) {
  const entryTotal = input.entryTotal
  if (typeof entryTotal !== "number" || !Number.isFinite(entryTotal)) return null
  const total = Math.max(0, Math.floor(entryTotal))
  // The next page ends before the entries already held at the newest end.
  const before = Math.max(0, Math.floor(input.entriesShown))
  if (total <= before) return null
  const pageSize = Math.max(
    1,
    Math.floor(input.pageSize && input.pageSize > 0 ? input.pageSize : CODEVALANCHE_STUDIO_CONVERSATION_PAGE_SIZE),
  )
  const limit = Math.min(pageSize, total - before)
  return {
    url: buildStudioConversationSliceUrl({
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      limit,
      before,
      beforeEntryId: input.oldestEntryId,
      beforeEntryCreatedAt: input.oldestEntryCreatedAt,
      ifRevision: input.revision,
    }),
    limit,
    before,
    // Entries still missing after this page lands.
    olderRemainingAfter: total - before - limit,
  }
}

export type StudioConversationHistoryStatus = "complete" | "partial" | "loading" | "incomplete"

/**
 * What the reader is told about history that is not on screen.
 *
 * `incomplete` is the state the review asked for and the one the app could not
 * express: older entries exist, they are NOT loaded, and the last attempt to load
 * them failed. `complete` covers both a whole thread and a report that never
 * claimed to be short — in neither case is there anything to say.
 *
 * `partial` and `loading` exist since history became ON DEMAND (9 Oct 2026):
 * older entries that nobody has asked for yet are not "loading", they are simply
 * not read; `loading` is the one page the reader's climb has in flight, which is
 * what the transcript's quiet "Loading earlier messages…" row shows.
 */
export function resolveStudioConversationHistoryState(input: {
  entriesShown: number
  entryTotal: number | null | undefined
  failed: boolean
  /** A page the reader asked for is in flight. */
  loading?: boolean
}): { status: StudioConversationHistoryStatus; olderRemaining: number } {
  const entryTotal = input.entryTotal
  if (typeof entryTotal !== "number" || !Number.isFinite(entryTotal)) {
    return { status: "complete", olderRemaining: 0 }
  }
  const olderRemaining = Math.max(0, Math.floor(entryTotal) - Math.max(0, Math.floor(input.entriesShown)))
  if (olderRemaining === 0) return { status: "complete", olderRemaining: 0 }
  if (input.failed) return { status: "incomplete", olderRemaining }
  return { status: input.loading ? "loading" : "partial", olderRemaining }
}

/**
 * The delay before the Nth automatic retry, or null once the backoff is spent.
 *
 * BOUNDED ON PURPOSE. A transcript whose history cannot be read is a state the
 * reader is told about and offered a button for; it is not a reason to keep a
 * failing request in a loop against a sidecar that is already struggling.
 */
export function nextStudioConversationHistoryRetryDelayMs(failures: number): number | null {
  const index = Math.floor(failures) - 1
  if (index < 0) return STUDIO_CONVERSATION_HISTORY_RETRY_BACKOFF_MS[0]
  return index < STUDIO_CONVERSATION_HISTORY_RETRY_BACKOFF_MS.length
    ? STUDIO_CONVERSATION_HISTORY_RETRY_BACKOFF_MS[index]
    : null
}

type ConversationReportEntryLike = { id?: unknown; createdAt?: unknown }

/**
 * Merges one older page into the thread on screen.
 *
 * Refuses everything that is not demonstrably the same thread in the same
 * project, and merges BY ENTRY ID rather than by position: the alignment a
 * `before` offset assumes is broken the moment the thread grows at the newest
 * end, which is exactly what a live run does while a page is in flight. Ids that
 * are already shown are dropped, so a page that overlaps — or the same page
 * arriving twice after a retry — cannot duplicate a turn.
 *
 * The merged entries are ordered oldest-first, like every report: the page is
 * older than what is shown, so it goes in front, and `createdAt` is used to
 * settle the order whenever both ends carry it.
 */
export function mergeStudioConversationHistoryPage(
  payload: StudioSelectedWorkspacePayload | null,
  page: StudioConversationCompletedHistory | null,
): StudioSelectedWorkspacePayload | null {
  if (!payload || !page) return payload
  if (page.workspaceId !== payload.workspace.id) return payload
  if (page.conversationId !== payload.selectedConversationId) return payload
  const shown = (payload.conversationReport?.entries ?? []) as ConversationReportEntryLike[]
  const arriving = (page.slice.conversationReport?.entries ?? []) as ConversationReportEntryLike[]
  if (arriving.length === 0) return payload
  const shownIds = new Set<unknown>(
    shown.map((entry) => entry?.id).filter((id) => id !== undefined && id !== null),
  )
  const older = arriving.filter((entry) => !shownIds.has(entry?.id))
  // Nothing new: a page that only restates what is on screen is not an update,
  // and publishing it would restart the effect that asked for it.
  if (older.length === 0) return payload
  const entries = [...older, ...shown].sort((left, right) => {
    const leftAt = typeof left?.createdAt === "string" ? left.createdAt : ""
    const rightAt = typeof right?.createdAt === "string" ? right.createdAt : ""
    return leftAt.localeCompare(rightAt)
  })
  const declaredTotal = page.slice.conversationReport?.entryTotal
  const shownTotal = payload.conversationReport?.entryTotal
  const entryTotal = Math.max(
    entries.length,
    typeof declaredTotal === "number" ? declaredTotal : 0,
    typeof shownTotal === "number" ? shownTotal : 0,
  )
  return {
    ...payload,
    conversationReport: {
      ...payload.conversationReport,
      entries: entries as typeof payload.conversationReport.entries,
      entryTotal,
      entriesTruncated: entries.length < entryTotal,
    },
  }
}
