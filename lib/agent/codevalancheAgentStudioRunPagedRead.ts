import type { AgentMessageResponses } from "./codevalancheAgentMessage.generated.ts"
import {
  getCodevalancheAgentRunEventDetail,
  getCodevalancheAgentRunEventsPage,
  type CodevalancheAgentEvent,
  type CodevalancheAgentProtocolFetch,
} from "./codevalancheAgentProtocolClient.ts"
import {
  CODEVALANCHE_AGENT_RUN_EVENTS_PAGE_MAX_EVENTS,
  CODEVALANCHE_AGENT_RUN_EVENT_DETAIL_MAX_BYTES,
  decodeCodevalancheAgentRunEventDetail,
  readCodevalancheAgentRunEventDetailChunk,
  readCodevalancheAgentRunEventsPage,
  type CodevalancheAgentRunEventsPageGap,
} from "./codevalancheAgentRunEventsPage.ts"
import type { CodevalancheAgentRunState } from "./codevalancheAgentPlatformKernel.ts"
import { isCodevalancheAgentRunControlOf } from "./codevalancheAgentRunControlProjection.ts"
import {
  appendCodevalancheAgentStudioRunLedgerEvents,
  createCodevalancheAgentStudioRunEventLedger,
  type CodevalancheAgentStudioRunEventLedger,
} from "./codevalancheAgentStudioRunLedger.ts"

/**
 * P3 (9 Oct 2026): HOW THE STUDIO FOLLOWS A RUN PAGE BY PAGE.
 *
 * Two cursors, never confused:
 *  - RECEIVED: how far the server's pages have carried this read. A page that
 *    names a gap carries it past the gap's seq: the event exists, it was not sent.
 *  - APPLIED: the ledger -- every event of the run from seq 1, contiguous, each
 *    one held whole. It moves only by appending, and it never passes a gap until
 *    the gap's detail has been read to its last byte, its digest matches, it
 *    decodes, and it is the very event the gap named.
 *
 * A page or chunk that cannot be read is REFUSED: nothing of it is applied, the
 * applied cursor stays the last safe one, and nothing else is read in its place
 * (no whole-run read: an invalid answer is not an older server). A server that
 * answers without any page does not page at all -- it ignored `pageVersion` --
 * and the caller reads that answer as the cursor read it is.
 *
 * "Done" is the head: only a page that reaches the head carries the run's
 * state (or its control), and only then has this read applied everything the
 * server holds. A terminal run behind its head is not a complete transcript.
 *
 * E1 (F01) unchanged in substance: from a cursor where the caller holds the
 * run's state, the read asks for the control; the held state stands only if the
 * control is its own, otherwise the pages are read again without it (and the
 * state comes with the page that reaches the head).
 */
/**
 * The pages one read may take before it answers "behind" (and the next read goes
 * on from there): 64 MiB of events at most. Every page is bounded on its own;
 * this only bounds how long one read holds the view's serial read queue. A
 * read that stops short also leaves the live attachment to start behind the
 * head (and lag), so it is set well above a long run (14.8 MB: ~60 pages).
 */
const CODEVALANCHE_AGENT_STUDIO_RUN_PAGES_PER_READ = 256

export type CodevalancheAgentStudioRunReadCursor = {
  receivedSeq: number
  appliedSeq: number
}

export type CodevalancheAgentStudioRunPagedRead =
  /** Applied to the head the page named. `response` carries the state, or the control the caller asked for. */
  | { kind: "head"; response: AgentMessageResponses["runs.events"]; afterSeq: number; headSeq: number; cursor: CodevalancheAgentStudioRunReadCursor }
  /** The pages this read may take ran out before the head; what they carried is applied. */
  | { kind: "behind"; cursor: CodevalancheAgentStudioRunReadCursor }
  /** A page or chunk failed its checks: nothing of it applied. */
  | { kind: "refused"; error: string; cursor: CodevalancheAgentStudioRunReadCursor }
  /** The server answered with its own refusal, or not at all. */
  | { kind: "failed"; response: AgentMessageResponses["runs.events"] | null; afterSeq: number; cursor: CodevalancheAgentStudioRunReadCursor }
  /** The server does not page: its first answer is a legacy cursor read. */
  | { kind: "unpaged"; response: AgentMessageResponses["runs.events"]; afterSeq: number; cursor: CodevalancheAgentStudioRunReadCursor }
  /** The reader went away; the ledger was left as it was at that point. */
  | { kind: "superseded"; cursor: CodevalancheAgentStudioRunReadCursor }

export async function readCodevalancheAgentStudioRunPages(input: {
  ledger: CodevalancheAgentStudioRunEventLedger
  fetchImpl: CodevalancheAgentProtocolFetch
  isCurrent: () => boolean
  onNewEvents?: (events: readonly CodevalancheAgentEvent[]) => void
  signal?: AbortSignal
  /** A checked page, after its contiguous events and any detail were applied. */
  onPage?: (headSeq: number) => boolean | void | Promise<boolean | void>
  acceptEvents?: (events: readonly CodevalancheAgentEvent[]) => boolean
  /** The run's state the caller holds at `afterSeq`, if any: only from there is the control asked for. */
  heldStateAt?: (afterSeq: number) => CodevalancheAgentRunState | undefined
  pageSize?: number
  maxPages?: number
}): Promise<CodevalancheAgentStudioRunPagedRead> {
  const { ledger, fetchImpl } = input
  const isCurrent = () => !input.signal?.aborted && input.isCurrent()
  const runId = ledger.runId
  const pageSize = Math.max(1, Math.min(CODEVALANCHE_AGENT_RUN_EVENTS_PAGE_MAX_EVENTS, Math.trunc(input.pageSize ?? CODEVALANCHE_AGENT_RUN_EVENTS_PAGE_MAX_EVENTS)))
  const cursor: CodevalancheAgentStudioRunReadCursor = { receivedSeq: ledger.events.length, appliedSeq: ledger.events.length }
  const syncAppliedCursor = () => {
    cursor.appliedSeq = ledger.events.length
    cursor.receivedSeq = Math.max(cursor.receivedSeq, cursor.appliedSeq)
  }
  const apply = (events: readonly CodevalancheAgentEvent[]): boolean => {
    if (!isCurrent() || input.acceptEvents?.(events) === false) return false
    const { appended, gap } = appendCodevalancheAgentStudioRunLedgerEvents(ledger, events)
    if (appended.length > 0) input.onNewEvents?.(appended)
    // The live stream may extend the same ledger meanwhile: applied is always the ledger.
    syncAppliedCursor()
    return !gap
  }
  let pagesLeft = Math.max(1, Math.trunc(input.maxPages ?? CODEVALANCHE_AGENT_STUDIO_RUN_PAGES_PER_READ))
  let askControl = true
  for (let pages = 0; pagesLeft > 0; pages += 1, pagesLeft -= 1) {
    if (!isCurrent()) return { kind: "superseded", cursor }
    const afterSeq = ledger.events.length
    const held = askControl ? input.heldStateAt?.(afterSeq) : undefined
    let response: AgentMessageResponses["runs.events"]
    try {
      response = await getCodevalancheAgentRunEventsPage(runId, afterSeq, fetchImpl, { pageSize, signal: input.signal, ...(held ? { projection: "control" as const } : {}) })
    } catch {
      if (!isCurrent()) return { kind: "superseded", cursor }
      return { kind: "failed", response: null, afterSeq, cursor }
    }
    if (!isCurrent()) return { kind: "superseded", cursor }
    if (!response.ok) return { kind: "failed", response, afterSeq, cursor }
    if (response.page === undefined) {
      return pages === 0 ? { kind: "unpaged", response, afterSeq, cursor } : { kind: "refused", error: "page_missing", cursor }
    }
    const read = readCodevalancheAgentRunEventsPage(response.page, { runId, afterSeq, pageSize })
    if (!read.ok) return { kind: "refused", error: read.error, cursor }
    const page = read.page
    if (page.complete !== Boolean(response.state || response.control)) {
      return { kind: "refused", error: page.complete ? "page_head_without_state" : "page_state_before_head", cursor }
    }
    cursor.receivedSeq = Math.max(cursor.receivedSeq, page.nextAfterSeq)
    if (!isCurrent()) return { kind: "superseded", cursor }
    if (!apply(page.events)) return { kind: "refused", error: "page_not_contiguous", cursor }
    if (page.gap) {
      const detail = await readCodevalancheAgentStudioRunEventDetail(page.gap, fetchImpl, isCurrent, input.signal)
      if (!detail.ok) return detail.superseded ? { kind: "superseded", cursor } : { kind: "refused", error: detail.error, cursor }
      if (!isCurrent()) return { kind: "superseded", cursor }
      if (!apply([detail.event])) return { kind: "refused", error: "detail_not_contiguous", cursor }
    }
    if (await input.onPage?.(page.headSeq) === false) return { kind: "refused", error: "page_observer_refused", cursor }
    if (!isCurrent()) return { kind: "superseded", cursor }
    if (!page.complete) continue
    // The stream can advance the ledger while the completed page is in transit.
    syncAppliedCursor()
    if (page.headSeq !== cursor.appliedSeq) continue
    if (response.state || !response.control) return { kind: "head", response, afterSeq, headSeq: page.headSeq, cursor }
    // Nothing new at the held state's cursor: it stands only if the control is its own.
    if (held && page.nextAfterSeq === afterSeq && isCodevalancheAgentRunControlOf(response.control, held, { eventCount: afterSeq, lastSeq: afterSeq })) {
      return { kind: "head", response: { ...response, state: held }, afterSeq, headSeq: page.headSeq, cursor }
    }
    // Otherwise the state is read: once more, without the control (one read past the budget at most).
    askControl = false
    pagesLeft = Math.max(pagesLeft, 2)
  }
  return { kind: "behind", cursor }
}

/**
 * #124 (13 Oct 2026): the answer the whole read (`GET .../events`) gives a view
 * that OPENS a run -- its state and every event, in order, each once -- read in
 * bounded pages from the run's first event: the state is the one the page that
 * reached the head carried, the events are the pages', checked and applied in
 * a ledger of their own exactly as a watching view applies them. RETIRED HERE
 * for the conversation that opens a long run: one answer of every event (32.9
 * MB at 20,014 events), built, sanitized and serialized in one turn of the
 * desktop's event loop.
 *
 * A typed outcome when pages cannot reach the head. Refused or abandoned reads
 * never fall back to an unbounded request. A desktop that does not page answers the
 * first page as the cursor read from 0 -- the state and every event -- and that
 * answer is returned as it is.
 */
export async function readCodevalancheAgentStudioRunWholeInPages(input: {
  runId: string
  fetchImpl: CodevalancheAgentProtocolFetch
  pageSize?: number
  ledger?: CodevalancheAgentStudioRunEventLedger
  isCurrent?: () => boolean
  signal?: AbortSignal
  onNewEvents?: (events: readonly CodevalancheAgentEvent[]) => void
  onPage?: (headSeq: number) => boolean | void | Promise<boolean | void>
  acceptEvents?: (events: readonly CodevalancheAgentEvent[]) => boolean
}): Promise<CodevalancheAgentStudioRunPagedRead> {
  const ledger = input.ledger ?? createCodevalancheAgentStudioRunEventLedger(input.runId)
  const read = await readCodevalancheAgentStudioRunPages({
    ledger, fetchImpl: input.fetchImpl, isCurrent: input.isCurrent ?? (() => true),
    signal: input.signal, onNewEvents: input.onNewEvents, onPage: input.onPage, acceptEvents: input.acceptEvents,
    ...(input.pageSize !== undefined ? { pageSize: input.pageSize } : {}),
    // Every page is bounded on its own; an opening read goes on to the head
    // (2,097,152 events at 128 a page); past that it remains honestly behind.
    maxPages: 16_384,
  })
  if (read.kind !== "head") return read
  const { page: _page, ...answer } = read.response
  return { ...read, response: { ...answer, events: [...ledger.events] } }
}

/** Every chunk of a gap's detail, in order, each checked; the event only when all of it is whole and exact. */
async function readCodevalancheAgentStudioRunEventDetail(
  gap: CodevalancheAgentRunEventsPageGap,
  fetchImpl: CodevalancheAgentProtocolFetch,
  isCurrent: () => boolean,
  signal?: AbortSignal,
): Promise<{ ok: true; event: CodevalancheAgentEvent } | { ok: false; error: string; superseded?: true }> {
  if (gap.bytes > CODEVALANCHE_AGENT_RUN_EVENT_DETAIL_MAX_BYTES) return { ok: false, error: "detail_too_large" }
  const bytes = new Uint8Array(gap.bytes)
  let offset = 0
  let sha256: string | undefined
  while (offset < gap.bytes) {
    if (!isCurrent()) return { ok: false, error: "detail_read_superseded", superseded: true }
    let response
    try {
      response = await getCodevalancheAgentRunEventDetail(gap.ref, offset, fetchImpl, { signal })
    } catch {
      if (!isCurrent()) return { ok: false, error: "detail_read_superseded", superseded: true }
      return { ok: false, error: "detail_unavailable" }
    }
    if (!isCurrent()) return { ok: false, error: "detail_read_superseded", superseded: true }
    if (!response.ok) return { ok: false, error: response.error || "detail_unavailable" }
    const chunk = readCodevalancheAgentRunEventDetailChunk(response.detail, { gap, offset, ...(sha256 ? { sha256 } : {}) })
    if (!chunk.ok) return chunk
    if (!isCurrent()) return { ok: false, error: "detail_read_superseded", superseded: true }
    bytes.set(chunk.bytes, offset)
    offset = chunk.nextOffset
    sha256 = chunk.sha256
  }
  return decodeCodevalancheAgentRunEventDetail(bytes, { gap, sha256: sha256! })
}
