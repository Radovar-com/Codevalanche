import type { CodevalancheAgentApiResponse } from "./codevalancheAgentApiRuntime.ts"
import {
  readCodevalancheAgentRunSummary,
  readCodevalancheAgentTranscriptPageProjection,
  type CodevalancheAgentProjectionSource,
  type CodevalancheAgentProjectionSourceProvider,
} from "./codevalancheAgentDurableEventLogProjections.ts"
import { type CodevalancheAgentEventReader } from "./codevalancheAgentEventStore.ts"
import {
  buildCodevalancheAgentRunEventsPage,
  readCodevalancheAgentRunEventsPageRequest,
  type CodevalancheAgentRunEventsPageRequest,
} from "./codevalancheAgentRunEventsPage.ts"
import type { CodevalancheRuntimeTruth } from "./codevalancheAgentRuntimeTruth.ts"

/**
 * #124 (13 Oct 2026): WHAT A RUN-ADDRESSED READ NEEDS OF A RUN, WITHOUT READING THE RUN.
 *
 * BEFORE: every `GET .../events` -- a cursor read, a bounded page -- first read
 * the WHOLE run for its authorization (which looks at one event, the run's
 * `run.started`), then the API runtime read it twice more (the interrupted-run
 * check and the answer), validated it twice and replayed it twice. On a run of
 * 20,014 events that is 60,042 events handed out per request: 60-100 ms of a
 * blocked event loop for a page of 128 events, and 157 pages to open the run
 * took 9 s.
 *
 * NOW, where the store has a verified index (the desktop's signed journal):
 *  - the authorization reads the run's first event, from its recorded position;
 *  - a watcher's attachment reads the run's head and whether it ended from the
 *    run's summary, not from its events;
 *  - a page that cannot reach the head is read as that page: the run's summary
 *    says where the head is, and the page's events are read from their recorded
 *    positions. Such a page carries no state (P3), so nothing here replays,
 *    settles or validates the run: the page that reaches the head still takes
 *    the whole read, exactly as before, and that is where an interrupted run is
 *    settled and the run's log is validated.
 *
 * Every event read here goes through the store's own read boundary (the
 * source's `sanitize`, the Codex context attestation in the desktop), exactly as
 * `listImmutable` would hand it out. A store without an index -- the in-memory
 * store, a legacy unsigned journal -- answers `null` / the whole read, so
 * nothing changes for it. Read-only: nothing here writes the journal.
 */

type CodevalancheAgentIndexedReader = CodevalancheAgentEventReader & CodevalancheAgentProjectionSourceProvider
type IndexedSource = Extract<CodevalancheAgentProjectionSource, { kind: "indexed" }>

function readIndexedSource(store: CodevalancheAgentIndexedReader): IndexedSource | null {
  const source = store.readCodevalancheAgentProjectionSource?.() ?? null
  return source && source.kind === "indexed" ? source : null
}

/**
 * The answer to a paged read (`list_events` with `page`, P3) whose page cannot
 * reach the run's head -- the answer `answerCodevalancheAgentRunEventsCursorRead`
 * gives such a page (the page, no state, no control), built from the page's own
 * events. `null` whenever the whole read must decide: no index, an invalid
 * request, a run whose seqs are not exactly 1..head, a page that may reach the
 * head, or a window that is not the contiguous page the summary promised.
 */
export function answerCodevalancheAgentRunEventsPageBehindHead(input: {
  store: CodevalancheAgentIndexedReader
  requestId: string
  runId: string
  afterSeq: number | undefined
  page: CodevalancheAgentRunEventsPageRequest | undefined
  runtimeTruth?: CodevalancheRuntimeTruth
  sanitize: (response: CodevalancheAgentApiResponse) => CodevalancheAgentApiResponse
}): CodevalancheAgentApiResponse | null {
  const { requestId, runId, afterSeq } = input
  if (input.page === undefined || afterSeq === undefined || !Number.isSafeInteger(afterSeq) || afterSeq < 0) return null
  const request = readCodevalancheAgentRunEventsPageRequest(input.page)
  if (!request.ok) return null
  const pageSize = request.request.pageSize
  const source = readIndexedSource(input.store)
  if (!source) return null
  const summary = readCodevalancheAgentRunSummary(source, runId)
  if (!summary || summary.firstSeq !== 1 || summary.eventCount !== summary.lastSeq || afterSeq + pageSize >= summary.lastSeq) return null
  const window = readCodevalancheAgentTranscriptPageProjection({ source, runId, afterSeq, limit: pageSize }).value.events
  if (window.length !== pageSize || window.some((event, index) => event.runId !== runId || event.seq !== afterSeq + index + 1)) return null
  const first = afterSeq === 0 ? window[0] : readCodevalancheAgentTranscriptPageProjection({ source, runId, afterSeq: 0, limit: 1 }).value.events[0]
  const built = buildCodevalancheAgentRunEventsPage({ runId, events: window, afterSeq, pageSize, window: { headSeq: summary.lastSeq, first } })
  if (!built.ok || built.page.complete) return null
  return { ...input.sanitize({ requestId, ok: true, runId, ...(input.runtimeTruth ? { runtimeTruth: input.runtimeTruth } : {}) }), page: built.page }
}
