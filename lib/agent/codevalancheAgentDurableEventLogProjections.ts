import {
  type CodevalancheAgentDurableEventLogAppendCache,
} from "./codevalancheAgentDurableEventLogCache.ts"
import {
  foldCodevalancheAgentDurableRunSummaryAttention,
  readCodevalancheAgentDurableEventLogIndexedEvents,
  type CodevalancheAgentDurableEventLogIndex,
  type CodevalancheAgentDurableRunSummary,
} from "./codevalancheAgentDurableEventLogIndex.ts"
import {
  readCodevalancheAgentDurableEventLogResidentRunEvents,
} from "./codevalancheAgentDurableEventLogResidentCache.ts"
import { parseCodevalancheAgentEventLine } from "./codevalancheAgentDurableEventLogFileUtils.ts"
import { readCodevalancheAgentDurableEventLogLineSpans } from "./codevalancheAgentDurableEventLogScan.ts"
import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"
import { isCodevalancheProjectsControlEvent, PROJECT_CONTROL_STREAM_PREFIX } from "../projects/codevalancheProjectsControlValidation.ts"
import {
  readCodevalancheAgentEventsForProjection,
  type CodevalancheAgentEventReader,
} from "./codevalancheAgentRunOwner.ts"

/**
 * The read surface the frequent paths use, instead of the whole journal.
 *
 * THE BOUNDARY. `CodevalancheAgentEventStore` is the mutation-and-history
 * interface: `list()` hands back the journal, deep-cloned, because that is its
 * contract and some callers genuinely mutate what they are given. This is the
 * separate, read-only, SYNCHRONOUS service for callers that only project. It
 * never becomes async behind a caller's back -- every function here returns a
 * value, and the I/O it does is the same `readSync` the store already does on
 * the same thread. A path that needs asynchrony has to say so at its own call
 * site.
 *
 * WHAT EVERY RESULT CARRIES. An owner and a verified revision. The owner is the
 * tenant the caller says it is asking as -- stated, not inferred, so a
 * projection computed for Guest can never be mistaken for one computed for an
 * account. The revision is the verified frontier the answer came from: the
 * committed version of the artifacts, the number of lines the chain walk
 * verified, and the MAC at that frontier. Two projections that carry the same
 * revision were computed from the same verified history; two that do not were
 * not, and a caller that cached one can tell.
 *
 * WHAT A CURSOR MAY DO. Narrow. `afterSeq` and `limit` remove events from an
 * answer and can never add one, and neither can change the RUN or the tenant a
 * result is about. A page that hit its limit says so (`truncated`) rather than
 * looking like a complete tail -- silent truncation is the defect the
 * transport-side fence exists to catch.
 *
 * WHAT THIS IS NOT. Authorisation. A summary carries the run's own attested
 * scope so a caller can decide, and every caller still decides through the same
 * authorization service it used before. Nothing here grants anything.
 */

type CodevalancheAgentProjectionRevision = {
  committedVersion: string | null
  verifiedLineCount: number
  lastMac: string | null
}

export type CodevalancheAgentProjectionOwner = {
  /** The tenant the caller is asking as. Null means "not scoped by this call". */
  tenantId: string | null
}

export type CodevalancheAgentProjection<T> = {
  owner: CodevalancheAgentProjectionOwner
  revision: CodevalancheAgentProjectionRevision
  value: T
}

/**
 * The source a projection reads from.
 *
 * An indexed store hands over its index; anything else (an in-memory store, a
 * legacy unsigned journal) hands over its events and is projected from those.
 * The fallback is deliberately the SLOW path and deliberately present: a
 * projection that silently returned nothing for a store it did not recognise
 * would be a correctness bug wearing a performance costume.
 */
export type CodevalancheAgentProjectionSource =
  | {
      kind: "indexed"
      index: CodevalancheAgentDurableEventLogIndex
      cache?: CodevalancheAgentDurableEventLogAppendCache
      /**
       * The read boundary a wrapping store imposes on every event it hands out.
       *
       * A store may WRAP the journal -- the Codex context-window attestation
       * does, and it strips an occupancy claim whose opaque handle no longer
       * verifies. A projection that read the index directly would walk straight
       * past that boundary, which would not be a faster read but a different,
       * weaker one. So a wrapper that provides an indexed source provides its
       * sanitizer with it, and every event this module returns goes through it.
       */
      sanitize?: (event: CodevalancheAgentEvent) => CodevalancheAgentEvent
      /**
       * #83: runs retired next to the journal, by the `lastSeq` each was
       * retired at (`codevalancheAgentDurableEventLogRetiredRuns.ts`). Only the
       * active-runs projection reads it, and only while a run still ends there.
       */
      retired?: ReadonlyMap<string, number>
    }
  | { kind: "events"; events: readonly CodevalancheAgentEvent[] }

/**
 * A store that can hand a projection its index instead of its history.
 *
 * Declared here, and OPTIONAL, so a store that does not have an index is not
 * broken by the existence of this service: `resolveCodevalancheAgentProjectionSource`
 * falls back to the store's own read. The member is named in full because a
 * wrapping store has to forward it deliberately -- dropping it silently is how
 * `listImmutable` ended up unreachable in every shipped build.
 */
export type CodevalancheAgentProjectionSourceProvider = {
  readCodevalancheAgentProjectionSource?: () => CodevalancheAgentProjectionSource | null
}

export function resolveCodevalancheAgentProjectionSource(
  store: CodevalancheAgentEventReader & CodevalancheAgentProjectionSourceProvider,
): CodevalancheAgentProjectionSource {
  const provided = store.readCodevalancheAgentProjectionSource?.()
  if (provided) return provided
  return { kind: "events", events: readCodevalancheAgentEventsForProjection(store) }
}

export type CodevalancheAgentActiveRunsProjectionValue = {
  /** Runs whose journal tail is not terminal -- the only ones worth replaying. */
  active: CodevalancheAgentDurableRunSummary[]
  /** Total runs the journal holds, so a caller can report what it did NOT read. */
  totalRuns: number
}

/**
 * The candidates, without the history.
 *
 * A run that wrote `run.finished`, `run.failed` or `run.cancelled` is finished
 * whatever a replay would say, and the summary knows that without reading one
 * event. On the owner's journal this turns "402 runs, 121491 events" into "27
 * runs" before anything is read at all.
 *
 * #83: a run retired next to the journal is not active while its summary still
 * ends at the `seq` it was retired at; any later event makes it active again.
 */
export function readCodevalancheAgentActiveRunsProjection(input: {
  source: CodevalancheAgentProjectionSource
  owner?: CodevalancheAgentProjectionOwner
}): CodevalancheAgentProjection<CodevalancheAgentActiveRunsProjectionValue> {
  const summaries = collectCodevalancheAgentRunSummaries(input.source)
  const retired = input.source.kind === "indexed" ? input.source.retired : undefined
  return {
    owner: input.owner ?? { tenantId: null },
    revision: readCodevalancheAgentProjectionRevision(input.source),
    value: {
      active: summaries.filter((summary) => !summary.terminal && retired?.get(summary.runId) !== summary.lastSeq),
      totalRuns: summaries.length,
    },
  }
}

export type CodevalancheAgentRunEventsProjectionValue = {
  runId: string
  summary: CodevalancheAgentDurableRunSummary | null
  events: CodevalancheAgentEvent[]
}

/**
 * One run's events. Bounded by the run, never by the journal.
 */
export function readCodevalancheAgentRunEventsProjection(input: {
  source: CodevalancheAgentProjectionSource
  runId: string
  owner?: CodevalancheAgentProjectionOwner
}): CodevalancheAgentProjection<CodevalancheAgentRunEventsProjectionValue> {
  const source = input.source
  const events = source.kind === "indexed"
    ? applyCodevalancheAgentProjectionSanitizer(
        source,
        // Through the byte-budgeted resident set when the source carries one, so
        // a run read twice in a tick is read from disk once and the budget
        // knows about both reads. Without a cache it is a direct indexed read,
        // which is still bounded by the run.
        source.cache
          ? readCodevalancheAgentDurableEventLogResidentRunEvents({
              cache: source.cache.resident,
              index: source.index,
              runId: input.runId,
            }).slice()
          : readCodevalancheAgentDurableEventLogIndexedEvents({ index: source.index, runId: input.runId }).events,
      )
    : source.events.filter((event) => event.runId === input.runId)
  return {
    owner: input.owner ?? { tenantId: null },
    revision: readCodevalancheAgentProjectionRevision(input.source),
    value: {
      runId: input.runId,
      summary: readCodevalancheAgentRunSummary(input.source, input.runId),
      events,
    },
  }
}

export type CodevalancheAgentTranscriptPageProjectionValue = {
  runId: string
  events: CodevalancheAgentEvent[]
  /** The cursor this page started after. */
  afterSeq: number
  /** The highest `seq` the run has, so a client knows what it is still missing. */
  head: number
  /** How many events matched the cursor before the limit was applied. */
  available: number
  /** True when the limit cut the answer short. Never silent. */
  truncated: boolean
}

export function readCodevalancheAgentTranscriptPageProjection(input: {
  source: CodevalancheAgentProjectionSource
  runId: string
  afterSeq?: number
  limit: number
  owner?: CodevalancheAgentProjectionOwner
}): CodevalancheAgentProjection<CodevalancheAgentTranscriptPageProjectionValue> {
  const afterSeq = Math.max(0, input.afterSeq ?? 0)
  const limit = Math.max(0, input.limit)
  const summary = readCodevalancheAgentRunSummary(input.source, input.runId)
  let events: CodevalancheAgentEvent[]
  let available: number
  if (input.source.kind === "indexed") {
    const read = readCodevalancheAgentDurableEventLogIndexedEvents({
      index: input.source.index,
      runId: input.runId,
      afterSeq,
      limit,
    })
    events = applyCodevalancheAgentProjectionSanitizer(input.source, read.events)
    available = read.total
  } else {
    const tail = input.source.events.filter((event) => event.runId === input.runId && event.seq > afterSeq)
    available = tail.length
    events = tail.slice(0, limit)
  }
  return {
    owner: input.owner ?? { tenantId: null },
    revision: readCodevalancheAgentProjectionRevision(input.source),
    value: {
      runId: input.runId,
      events,
      afterSeq,
      head: summary?.lastSeq ?? (events.length > 0 ? (events[events.length - 1] as CodevalancheAgentEvent).seq : afterSeq),
      available,
      truncated: events.length < available,
    },
  }
}

/**
 * Every event, one at a time, with nothing retained.
 *
 * Some questions genuinely need the whole journal: the highest id counter per
 * prefix at process start, and "has this admission request already started a
 * run". They do NOT need the whole journal IN MEMORY. This walks it run by run
 * through the indexed positions and hands each event to the visitor; the batch
 * for one run is dropped before the next one is read, so the peak is one run
 * rather than one journal.
 *
 * Deliberately NOT through the resident byte budget: a full sweep would evict
 * everything a live surface is using in order to cache a pass that happens once.
 *
 * The visitor may return "stop" when it has its answer.
 */
export function forEachCodevalancheAgentProjectionEvent(
  source: CodevalancheAgentProjectionSource,
  visit: (event: CodevalancheAgentEvent) => void | "stop",
): void {
  if (source.kind !== "indexed") {
    for (const event of source.events) {
      if (visit(event) === "stop") return
    }
    return
  }
  for (const runId of source.index.runIds) {
    const events = applyCodevalancheAgentProjectionSanitizer(
      source,
      readCodevalancheAgentDurableEventLogIndexedEvents({ index: source.index, runId }).events,
    )
    for (const event of events) {
      if (visit(event) === "stop") return
    }
  }
}

/**
 * Every run's `run.started`, in the order `forEachCodevalancheAgentProjectionEvent`
 * reaches them, without reading the rest of any run.
 *
 * WHY (lane MB, 24 Sep 2026 — H93 at the start of every run). Admission asks
 * one whole-journal question, "has this admission request already started a
 * run", and answered it with the generic walk above: every event of every run
 * read from disk and parsed, twice per start (before and after the native
 * reservation). On the owner's journal (507 MB, 167,554 events, 513 runs) one
 * pass is ~1.1 s of synchronous reading and parsing, and every start of a run
 * on 24 Sep 2026 (Sample Travel - West) took 1.6-1.9 s before `run.started`.
 *
 * WHY IT IS EXACT. The event-log validator makes `run.started` a run's first
 * event (`first_event_must_be_run_started`) and refuses a second one
 * (`duplicate_run_started`), and every append passes through it. So a run's
 * `run.started` is its first line, and that line is all this reads, in one
 * pass over the file. A run whose first line is anything else — a log this
 * product did not write — is read whole, as before, so nothing the walk would
 * have found is missed.
 */
export function forEachCodevalancheAgentRunStartedEvent(
  source: CodevalancheAgentProjectionSource,
  visit: (event: CodevalancheAgentEvent) => void | "stop",
): void {
  if (source.kind !== "indexed") {
    for (const event of source.events) {
      if (event.runId.startsWith(PROJECT_CONTROL_STREAM_PREFIX) || isCodevalancheProjectsControlEvent(event)) continue
      if (event.kind === "run.started" && visit(event) === "stop") return
    }
    return
  }
  const firsts: { runId: string; span: { byteOffset: number; byteLength: number; lineNumber: number } }[] = []
  for (const runId of source.index.runIds) {
    // Control streams remain indexed but have no native admission start. Skip
    // before reading any bytes, including the non-run.started history fallback.
    const summary = source.index.summaries.get(runId)
    if (runId.startsWith(PROJECT_CONTROL_STREAM_PREFIX) || (summary && isProjectSummary(summary))) continue
    const entry = source.index.runs.get(runId)
    if (!entry || entry.lineNumbers.length === 0) continue
    firsts.push({
      runId,
      span: {
        byteOffset: entry.byteOffsets[0] as number,
        byteLength: entry.byteLengths[0] as number,
        lineNumber: entry.lineNumbers[0] as number,
      },
    })
  }
  const lines = readCodevalancheAgentDurableEventLogLineSpans({
    filePath: source.index.eventsPath,
    spans: firsts.map((first) => first.span),
  })
  for (let position = 0; position < firsts.length; position += 1) {
    const { runId, span } = firsts[position] as (typeof firsts)[number]
    const [first] = applyCodevalancheAgentProjectionSanitizer(
      source,
      [parseCodevalancheAgentEventLine(lines[position] as string, span.lineNumber)],
    )
    const events = first?.kind === "run.started"
      ? [first]
      : applyCodevalancheAgentProjectionSanitizer(
        source,
        readCodevalancheAgentDurableEventLogIndexedEvents({ index: source.index, runId }).events,
      )
    for (const event of events) {
      if (event.kind === "run.started" && visit(event) === "stop") return
    }
  }
}

function readCodevalancheAgentProjectionRevision(
  source: CodevalancheAgentProjectionSource,
): CodevalancheAgentProjectionRevision {
  if (source.kind === "indexed") {
    return {
      committedVersion: source.index.committedVersion,
      verifiedLineCount: source.index.frontier.verifiedLineCount,
      lastMac: source.index.frontier.lastMac,
    }
  }
  // An unindexed source has no verified frontier to quote. Saying so is the
  // honest answer; inventing a revision would let a caller believe two answers
  // came from the same verified history when nothing checked that they did.
  return { committedVersion: null, verifiedLineCount: source.events.length, lastMac: null }
}

/**
 * Puts every event a projection returns through the wrapping store's read
 * boundary. No boundary means nothing to apply, which is the ordinary case for
 * the raw journal.
 */
function applyCodevalancheAgentProjectionSanitizer(
  source: Extract<CodevalancheAgentProjectionSource, { kind: "indexed" }>,
  events: CodevalancheAgentEvent[],
): CodevalancheAgentEvent[] {
  const sanitize = source.sanitize
  return sanitize ? events.map((event) => sanitize(event)) : events
}

function collectCodevalancheAgentRunSummaries(
  source: CodevalancheAgentProjectionSource,
): CodevalancheAgentDurableRunSummary[] {
  if (source.kind === "indexed") {
    return source.index.runIds
      .map((runId) => source.index.summaries.get(runId))
      .filter((summary): summary is CodevalancheAgentDurableRunSummary => Boolean(summary) && !isProjectSummary(summary!))
  }
  return buildCodevalancheAgentRunSummariesFromEvents(source.events)
}

export function readCodevalancheAgentRunSummary(
  source: CodevalancheAgentProjectionSource,
  runId: string,
): CodevalancheAgentDurableRunSummary | null {
  if (source.kind === "indexed") {
    const summary = source.index.summaries.get(runId)
    return summary && !isProjectSummary(summary) ? summary : null
  }
  return buildCodevalancheAgentRunSummariesFromEvents(source.events).find((summary) => summary.runId === runId) ?? null
}

const TERMINAL_KINDS = new Set(["run.finished", "run.failed", "run.cancelled"])
function isProjectSummary(summary: CodevalancheAgentDurableRunSummary): boolean {
  return summary.runId.startsWith(PROJECT_CONTROL_STREAM_PREFIX) || isCodevalancheProjectsControlEvent({ kind: summary.lastKind })
}

/**
 * The same summaries, for a source that has no index.
 *
 * Kept here rather than in the index module because it is a FALLBACK: it exists
 * so an in-memory store and a legacy unsigned journal answer the same questions,
 * and it must produce the same shape the indexed walk produces or the two paths
 * would diverge on a store swap.
 */
function buildCodevalancheAgentRunSummariesFromEvents(
  events: readonly CodevalancheAgentEvent[],
): CodevalancheAgentDurableRunSummary[] {
  const summaries = new Map<string, CodevalancheAgentDurableRunSummary>()
  let lineNumber = 0
  for (const event of events) {
    lineNumber += 1
    if (!event.runId || event.runId.startsWith(PROJECT_CONTROL_STREAM_PREFIX) || isCodevalancheProjectsControlEvent(event)) continue
    const workspace = event.kind === "run.started"
      ? (event.payload as { workspace?: { id?: unknown; rootRef?: unknown; conversationId?: unknown } })?.workspace
      : undefined
    const scope = {
      startedAt: event.kind === "run.started" ? event.ts : null,
      workspaceId: typeof workspace?.id === "string" && workspace.id ? workspace.id : null,
      workspaceRootRef: typeof workspace?.rootRef === "string" && workspace.rootRef ? workspace.rootRef : null,
      conversationId: typeof workspace?.conversationId === "string" && workspace.conversationId
        ? workspace.conversationId
        : null,
    }
    const existing = summaries.get(event.runId)
    if (!existing) {
      const summary: CodevalancheAgentDurableRunSummary = {
        runId: event.runId,
        eventCount: 1,
        firstSeq: event.seq,
        lastSeq: event.seq,
        firstTs: event.ts,
        lastTs: event.ts,
        lastKind: event.kind,
        terminal: TERMINAL_KINDS.has(event.kind),
        ...scope,
        pendingApprovalIds: [],
        pendingUserQuestionId: null,
        attentionStateKnown: true,
        authorizationLineNumber: lineNumber,
      }
      foldCodevalancheAgentDurableRunSummaryAttention(summary, event)
      summaries.set(event.runId, summary)
      continue
    }
    existing.eventCount += 1
    existing.lastSeq = event.seq
    existing.lastTs = event.ts
    existing.lastKind = event.kind
    foldCodevalancheAgentDurableRunSummaryAttention(existing, event)
    if (TERMINAL_KINDS.has(event.kind)) existing.terminal = true
    if (event.kind === "run.started") {
      existing.startedAt = scope.startedAt
      existing.workspaceId = scope.workspaceId
      existing.workspaceRootRef = scope.workspaceRootRef
      existing.conversationId = scope.conversationId
      existing.authorizationLineNumber = lineNumber
    }
  }
  return [...summaries.values()]
}
