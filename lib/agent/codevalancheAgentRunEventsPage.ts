import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"
import { redactCodevalancheAgentApiStructure } from "./codevalancheAgentApiTextRedaction.ts"
import { isRecord } from "../isRecord.ts"
import { invalidRunId } from "./codevalancheRunRecoveryRead.ts"
import { eventDetailRoute, type CodevalancheAgentRunEventDetailResponse } from "./codevalancheEventDetail.ts"
export type { CodevalancheAgentRunEventDetailResponse }
import { eventReadPolicy } from "./codevalancheEventReads.ts"
import { isCodevalancheAgentEvent } from "./codevalancheAgentProtocolParsers.ts"

/**
 * P3 (9 Oct 2026): A RUN'S EVENTS IN BOUNDED PAGES, AND ONE EVENT'S EXACT BYTES.
 *
 * The cursor read (`GET .../events?afterSeq=N`, Lot C — C7) answers every event
 * after the cursor in one answer: 14.8 MB at the end of a 2,669-event run. A
 * reader that opts in (`pageVersion=1`, an explicit version: another is refused,
 * its absence is the legacy answer) is answered a PAGE: at most 128 events and
 * at most 256 KiB of JSON UTF-8, the events being exactly those the legacy read
 * answers -- the same `CodevalancheAgentEvent`s of the same verified log, through
 * the same text pass every agent API answer takes. No event is cut to fit: one
 * that cannot fit any page is named instead (`gap.reason = "detail_required"`),
 * and the read-only detail endpoint hands its exact UTF-8 bytes over in chunks
 * of at most 256 KiB, with a digest of the whole.
 *
 * AN OBSERVATION, NOT AN AUTHORITY. A page proves nothing about the run beyond
 * what the log already says; it grants, admits and writes nothing, and this
 * module loads only the text pass and the event shape check
 * (tests/codevalanche-agent-run-read-projection-closure.test.mts).
 *
 * Both ends live here so they cannot drift: the server builds pages with
 * `buildCodevalancheAgentRunEventsPage`, the Studio checks each page and each
 * chunk with the readers below before a single event of it is applied.
 */
const CODEVALANCHE_AGENT_RUN_EVENTS_PAGE_VERSION = eventReadPolicy.values.pageVersion
export const CODEVALANCHE_AGENT_RUN_EVENTS_PAGE_MAX_EVENTS = eventReadPolicy.limits.pageSize.value
/** The page object's JSON, in UTF-8 bytes. */
const CODEVALANCHE_AGENT_RUN_EVENTS_PAGE_MAX_BYTES = eventReadPolicy.limits.pageBytes.value
/** One detail answer's whole JSON, in UTF-8 bytes. */
const CODEVALANCHE_AGENT_RUN_EVENT_DETAIL_CHUNK_MAX_BYTES = eventDetailRoute.limits.chunk.value
/** A reader's ceiling on what it will hold for one event before refusing it (not a server limit). */
export const CODEVALANCHE_AGENT_RUN_EVENT_DETAIL_MAX_BYTES = 512 * 1024 * 1024
const CODEVALANCHE_AGENT_RUN_EVENT_DETAIL_ENCODING = eventDetailRoute.encoding

export type CodevalancheAgentRunEventsPageRequest = { v: 1; pageSize: number }

type CodevalancheAgentRunEventDetailChunk = NonNullable<CodevalancheAgentRunEventDetailResponse["detail"]>
export type CodevalancheAgentRunEventRef = CodevalancheAgentRunEventDetailChunk["ref"]

export type CodevalancheAgentRunEventsPageGap = {
  reason: "detail_required"
  ref: CodevalancheAgentRunEventRef
  /** The event's JSON, in UTF-8 bytes: exactly what the detail chunks add up to. */
  bytes: number
}

export type CodevalancheAgentRunEventsPage = {
  v: 1
  /** The cursor the page was asked from. */
  afterSeq: number
  /** Where the next page starts. A gap counts: this is the fetch cursor, not what a reader may apply. */
  nextAfterSeq: number
  /** The run's last seq when the page was read. */
  headSeq: number
  /** True when `nextAfterSeq` is the head. A terminal run is not a complete transcript until then. */
  complete: boolean
  /** The events after `afterSeq`, contiguous, in seq order, as the legacy read answers them. */
  events: CodevalancheAgentEvent[]
  gap?: CodevalancheAgentRunEventsPageGap
}

/** What was asked for, or why it is refused. */
type EventsPageReading<T> = ({ ok: true } & T) | { ok: false; error: string }

/** UTF-8 length of `text`, as `TextEncoder` encodes it, without allocating it. */
function measureCodevalancheAgentUtf8Bytes(text: string): number {
  let bytes = 0
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && (text.charCodeAt(index + 1) & 0xfc00) === 0xdc00) {
      bytes += 4
      index += 1
    } else bytes += 3
  }
  return bytes
}

/**
 * The event as every agent API answer shows it: the same text pass
 * `sanitizeCodevalancheAgentApiResponse` applies to each event of `events`
 * (it walks values, so an event redacts the same alone as in the array).
 */
function readCodevalancheAgentPublicRunEvent(event: CodevalancheAgentEvent): CodevalancheAgentEvent {
  return redactCodevalancheAgentApiStructure(event)
}

/** The native journal a run was admitted under, as the public observation shows it; absent for any other run. */
function readCodevalancheAgentRunJournalLogId(events: readonly CodevalancheAgentEvent[]): string | undefined {
  const started = events[0]
  if (!started || started.kind !== "run.started") return undefined
  const payload = started.payload as { nativeRunBinding?: { journalLogId?: unknown } } | null
  const raw = payload?.nativeRunBinding?.journalLogId
  if (!isCodevalancheAgentRunReadId(raw)) return undefined
  return redactCodevalancheAgentApiStructure(raw) === raw ? raw : undefined
}

/** 1..512 characters, no control character: a run id or a journal id as the read protocol carries it. */
function isCodevalancheAgentRunReadId(value: unknown): value is string {
  return typeof value === "string" && !invalidRunId(value)
}

// Older starts carry no binding. When the writer does name the run or
// referenced journal, verify it before publishing either kind of page.
function matchesStartBinding(event: CodevalancheAgentEvent, journalLogId?: string): boolean {
  if (event.kind !== "run.started" || event.seq !== 1 || !isRecord(event.payload)) return true
  const binding = event.payload.nativeRunBinding
  if (!isRecord(binding)) return true
  if (typeof binding.runId === "string" && binding.runId !== event.runId) return false
  return journalLogId === undefined || typeof binding.journalLogId !== "string" || binding.journalLogId === journalLogId
}

const isCursor = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
const isPageSize = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= CODEVALANCHE_AGENT_RUN_EVENTS_PAGE_MAX_EVENTS

/** The request check both the route and the runtime apply: version 1, 1..128 events. */
export function readCodevalancheAgentRunEventsPageRequest(value: unknown): EventsPageReading<{ request: CodevalancheAgentRunEventsPageRequest }> {
  const request = value as Partial<CodevalancheAgentRunEventsPageRequest> | null
  if (!request || typeof request !== "object" || request.v !== CODEVALANCHE_AGENT_RUN_EVENTS_PAGE_VERSION) return { ok: false, error: "page_version_unsupported" }
  if (!isPageSize(request.pageSize)) return { ok: false, error: eventReadPolicy.errors[1] }
  return { ok: true, request: { v: 1, pageSize: request.pageSize } }
}

/**
 * The page of `events` (one run's verified log, in seq order) after `afterSeq`:
 * as many events as fit both bounds, each counted as the JSON it is sent as.
 * The envelope is reserved at its largest (every number at 2^53-1, a gap
 * named), so the page can never pass 256 KiB whatever ends it. A cursor past
 * the head is refused: a reader holding events the run does not have is wrong,
 * not up to date.
 *
 * #124: with `window`, `events` is not the run but the events after `afterSeq`
 * -- at least one page's worth, contiguous -- and the run's head and its first
 * event (where a native run names its journal) are the ones its index records.
 * The page is the one the whole run would give: the loop never looks past
 * `pageSize` events, nor before the cursor.
 */
export function buildCodevalancheAgentRunEventsPage(input: {
  runId: string
  events: readonly CodevalancheAgentEvent[]
  afterSeq: number
  pageSize: number
  window?: { headSeq: number; first: CodevalancheAgentEvent | undefined }
}): EventsPageReading<{ page: CodevalancheAgentRunEventsPage }> {
  const { runId, events, afterSeq, pageSize, window } = input
  if (!isPageSize(pageSize)) return { ok: false, error: eventReadPolicy.errors[1] }
  if (!isCursor(afterSeq)) return { ok: false, error: eventReadPolicy.errors[0] }
  const headSeq = window ? window.headSeq : events.at(-1)?.seq ?? 0
  if (afterSeq > headSeq) return { ok: false, error: eventReadPolicy.errors[2] }
  const journalLogId = readCodevalancheAgentRunJournalLogId(window ? (window.first ? [window.first] : []) : events)
  const ref = (seq: number): CodevalancheAgentRunEventRef => ({ ...(journalLogId ? { journalLogId } : {}), runId, seq })
  const largest = Number.MAX_SAFE_INTEGER
  const envelope = measureCodevalancheAgentUtf8Bytes(JSON.stringify({
    v: 1, afterSeq, nextAfterSeq: largest, headSeq, complete: false, events: [],
    gap: { reason: "detail_required", ref: ref(largest), bytes: largest },
  }))
  const budget = CODEVALANCHE_AGENT_RUN_EVENTS_PAGE_MAX_BYTES - envelope
  const pageEvents: CodevalancheAgentEvent[] = []
  let used = 0
  let gap: CodevalancheAgentRunEventsPageGap | undefined
  const start = events.findIndex((event) => event.seq > afterSeq)
  for (let index = start < 0 ? events.length : start; index < events.length && pageEvents.length < pageSize; index += 1) {
    const observed = readCodevalancheAgentPublicRunEvent(events[index]!)
    const bytes = measureCodevalancheAgentUtf8Bytes(JSON.stringify(observed))
    const cost = bytes + (pageEvents.length > 0 ? 1 : 0)
    if (used + cost <= budget) {
      pageEvents.push(observed)
      used += cost
      continue
    }
    // Too large for any page: named, never cut. Otherwise it opens the next page.
    if (bytes > budget) gap = { reason: "detail_required", ref: ref(observed.seq), bytes }
    break
  }
  const nextAfterSeq = gap ? gap.ref.seq : pageEvents.at(-1)?.seq ?? afterSeq
  return {
    ok: true,
    page: { v: 1, afterSeq, nextAfterSeq, headSeq, complete: nextAfterSeq === headSeq, events: pageEvents, ...(gap ? { gap } : {}) },
  }
}

const sameRef = (left: CodevalancheAgentRunEventRef, right: CodevalancheAgentRunEventRef) =>
  left.runId === right.runId && left.seq === right.seq && (left.journalLogId ?? null) === (right.journalLogId ?? null)

function readRef(value: unknown): CodevalancheAgentRunEventRef | null {
  if (!isRecord(value)) return null
  const ref = value
  if (Object.keys(ref).some((key) => key !== "journalLogId" && key !== "runId" && key !== "seq")) return null
  if (!isCodevalancheAgentRunReadId(ref.runId) || !isCursor(ref.seq) || ref.seq < 1) return null
  if ("journalLogId" in ref && !isCodevalancheAgentRunReadId(ref.journalLogId)) return null
  return { ...(typeof ref.journalLogId === "string" ? { journalLogId: ref.journalLogId } : {}), runId: ref.runId, seq: ref.seq }
}

/**
 * What a reader checks before it applies one event of a page: the version, the
 * cursor it asked from, the bounds it asked for (count and bytes), events of
 * this run contiguous from the cursor and each an event of the ledger's
 * contract, a gap only where the events stop, and an end that is the head.
 * Anything else is refused whole: a reader never applies part of a page it
 * cannot read.
 */
export function readCodevalancheAgentRunEventsPage(
  value: unknown,
  expected: { runId: string; afterSeq: number; pageSize: number },
): EventsPageReading<{ page: CodevalancheAgentRunEventsPage }> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, error: "page_invalid" }
  const page = value as Record<string, unknown>
  if (page.v !== CODEVALANCHE_AGENT_RUN_EVENTS_PAGE_VERSION) return { ok: false, error: "page_version_unsupported" }
  if (page.afterSeq !== expected.afterSeq) return { ok: false, error: "page_cursor_mismatch" }
  if (!isCursor(page.nextAfterSeq) || !isCursor(page.headSeq) || typeof page.complete !== "boolean") return { ok: false, error: "page_invalid" }
  if (!Array.isArray(page.events) || page.events.length > Math.min(expected.pageSize, CODEVALANCHE_AGENT_RUN_EVENTS_PAGE_MAX_EVENTS)) return { ok: false, error: "page_too_many_events" }
  if (measureCodevalancheAgentUtf8Bytes(JSON.stringify(page)) > CODEVALANCHE_AGENT_RUN_EVENTS_PAGE_MAX_BYTES) return { ok: false, error: "page_too_large" }
  const events = page.events as unknown[]
  for (const [index, event] of events.entries()) {
    if (!isCodevalancheAgentEvent(event) || event.v !== 1) return { ok: false, error: "page_event_invalid" }
    if (event.runId !== expected.runId || !matchesStartBinding(event)) return { ok: false, error: "page_event_other_run" }
    if (event.seq !== expected.afterSeq + index + 1) return { ok: false, error: "page_not_contiguous" }
  }
  const end = expected.afterSeq + events.length
  let gap: CodevalancheAgentRunEventsPageGap | undefined
  if (page.gap !== undefined) {
    const raw = page.gap as Record<string, unknown> | null
    const ref = readRef(raw?.ref)
    if (!raw || raw.reason !== "detail_required" || !ref || !Number.isSafeInteger(raw.bytes) || (raw.bytes as number) < 1) return { ok: false, error: "page_gap_invalid" }
    if (ref.runId !== expected.runId || ref.seq !== end + 1) return { ok: false, error: "page_gap_misplaced" }
    gap = { reason: "detail_required", ref, bytes: raw.bytes as number }
  }
  const nextAfterSeq = gap ? gap.ref.seq : end
  if (page.nextAfterSeq !== nextAfterSeq) return { ok: false, error: "page_next_cursor_mismatch" }
  if (page.headSeq < nextAfterSeq) return { ok: false, error: "page_head_behind" }
  if (page.complete !== (nextAfterSeq === page.headSeq)) return { ok: false, error: "page_end_mismatch" }
  if (!page.complete && events.length === 0 && !gap) return { ok: false, error: "page_no_progress" }
  return {
    ok: true,
    page: {
      v: 1, afterSeq: expected.afterSeq, nextAfterSeq, headSeq: page.headSeq, complete: page.complete,
      events: events as CodevalancheAgentEvent[], ...(gap ? { gap } : {}),
    },
  }
}

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u
const SHA256_HEX = /^[a-f0-9]{64}$/u

function decodeBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

// Check the reply identity before any caller sees a successful detail response.
// The paged reader additionally owns the gap size, digest continuity and decoded bytes.
export function readEventDetailHeader(
  detail: unknown,
  expected: { ref: CodevalancheAgentRunEventRef; offset: number; bytes?: number; sha256?: string },
): EventsPageReading<{ detail: CodevalancheAgentRunEventDetailChunk }> {
  if (!isRecord(detail)) return { ok: false, error: "detail_invalid" }
  if (detail.v !== CODEVALANCHE_AGENT_RUN_EVENTS_PAGE_VERSION) return { ok: false, error: "detail_version_unsupported" }
  const ref = readRef(detail.ref)
  if (!ref || !sameRef(ref, expected.ref)) return { ok: false, error: eventDetailRoute.errors[8] }
  const { totalBytes, nextOffset, complete, sha256, chunk } = detail
  if (!isCursor(totalBytes) || (expected.bytes !== undefined && totalBytes !== expected.bytes)) {
    return { ok: false, error: "detail_size_mismatch" }
  }
  if (detail.offset !== expected.offset) return { ok: false, error: "detail_offset_mismatch" }
  if (typeof sha256 !== "string" || !SHA256_HEX.test(sha256)) return { ok: false, error: "detail_digest_invalid" }
  if (expected.sha256 !== undefined && sha256 !== expected.sha256) return { ok: false, error: "detail_digest_changed" }
  if (detail.encoding !== CODEVALANCHE_AGENT_RUN_EVENT_DETAIL_ENCODING || typeof chunk !== "string") {
    return { ok: false, error: "detail_chunk_invalid" }
  }
  if (!isCursor(nextOffset) || nextOffset <= expected.offset || nextOffset > totalBytes) {
    return { ok: false, error: "detail_no_progress" }
  }
  if (typeof complete !== "boolean" || complete !== (nextOffset === totalBytes)) return { ok: false, error: "detail_end_mismatch" }
  // Preserve extension bytes. The page reader charges the entire received chunk.
  return { ok: true, detail: { ...detail, v: detail.v, ref, offset: expected.offset, nextOffset,
    totalBytes, complete, sha256, encoding: detail.encoding, chunk } }
}

/**
 * One chunk of a gap's detail, checked against the gap the page named and the
 * chunks before it: the same event and size, the offset asked for, the same
 * digest, real base64 of exactly `nextOffset - offset` bytes, forward progress,
 * an end only at the end, and the answer's bound. A chunk that fails any of it
 * is refused, and with it the event.
 */
export function readCodevalancheAgentRunEventDetailChunk(
  value: unknown,
  expected: { gap: CodevalancheAgentRunEventsPageGap; offset: number; sha256?: string },
): EventsPageReading<{ bytes: Uint8Array<ArrayBuffer>; nextOffset: number; complete: boolean; sha256: string }> {
  const checked = readEventDetailHeader(value, { ...expected.gap, offset: expected.offset, sha256: expected.sha256 })
  if (!checked.ok) return checked
  const { chunk, nextOffset, complete, sha256 } = checked.detail
  if (!BASE64.test(chunk)) return { ok: false, error: "detail_chunk_invalid" }
  if (measureCodevalancheAgentUtf8Bytes(JSON.stringify(value)) > CODEVALANCHE_AGENT_RUN_EVENT_DETAIL_CHUNK_MAX_BYTES) return { ok: false, error: "detail_chunk_too_large" }
  const bytes = decodeBase64(chunk)
  if (bytes.length !== nextOffset - expected.offset) return { ok: false, error: "detail_chunk_truncated" }
  return { ok: true, bytes, nextOffset, complete, sha256 }
}

/**
 * The event a gap named, from all of its bytes: the digest is the server's, the
 * bytes are UTF-8, they parse, the result is an event of the ledger's contract
 * and the one the gap named, and it serializes back to exactly these bytes. No
 * partial event is ever returned.
 */
export async function decodeCodevalancheAgentRunEventDetail(
  bytes: Uint8Array<ArrayBuffer>,
  expected: { gap: CodevalancheAgentRunEventsPageGap; sha256: string },
): Promise<EventsPageReading<{ event: CodevalancheAgentEvent }>> {
  if (bytes.length !== expected.gap.bytes) return { ok: false, error: "detail_size_mismatch" }
  const subtle = globalThis.crypto?.subtle
  if (!subtle) return { ok: false, error: "detail_digest_unavailable" }
  const digest = [...new Uint8Array(await subtle.digest("SHA-256", bytes))]
    .map((byte) => byte.toString(16).padStart(2, "0")).join("")
  if (digest !== expected.sha256) return { ok: false, error: "detail_digest_mismatch" }
  let event: unknown
  try {
    event = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
  } catch {
    return { ok: false, error: "detail_not_json" }
  }
  if (!isCodevalancheAgentEvent(event) || event.v !== 1 || event.runId !== expected.gap.ref.runId || event.seq !== expected.gap.ref.seq) {
    return { ok: false, error: "detail_event_mismatch" }
  }
  if (!matchesStartBinding(event, expected.gap.ref.journalLogId)) return { ok: false, error: "detail_event_mismatch" }
  if (measureCodevalancheAgentUtf8Bytes(JSON.stringify(event)) !== expected.gap.bytes) return { ok: false, error: "detail_not_exact" }
  return { ok: true, event }
}
