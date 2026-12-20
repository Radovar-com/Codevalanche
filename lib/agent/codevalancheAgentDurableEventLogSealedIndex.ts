import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { createExclusiveFileSync, moveEntrySync } from "../../desktop/bridge/durable-file-io.mjs"

import {
  buildCodevalancheAgentDurableEventLogHead,
  readCodevalancheAgentDurableEventLogAuditSecret,
} from "./codevalancheAgentDurableEventLogAudit.ts"
import { reportCodevalancheAgentDurableEventLogIssue } from "./codevalancheAgentDurableEventLogDiagnostics.ts"
import {
  verifyCodevalancheAgentDurableEventLogAuditStreaming,
  type CodevalancheAgentDurableEventLogIndex,
  type CodevalancheAgentDurableEventLogIndexSealing,
  type CodevalancheAgentDurableEventLogRunIndexEntry,
  type CodevalancheAgentDurableRunSummary,
} from "./codevalancheAgentDurableEventLogIndex.ts"
import { prepareContainedWriteUnderRootSync } from "../codevalanche/workspace/workspaceStoreFileTree.ts"
import type {
  CodevalancheAgentDurableEventLogManifest,
  CodevalancheAgentDurableEventLogPaths,
} from "./codevalancheAgentDurableEventLog.ts"

/**
 * The per-run index, sealed in fixed segments so the checkpoint stays bounded (#93).
 *
 * WHAT WAS WRONG. `events.index-checkpoint.json` carried the WHOLE index: every
 * event's position and every run's summary, ~4.7 KB per run, re-serialised at
 * every quiescent append. On the owner's journal it was 7.3 MB and growing; past
 * 16 MiB the writer refused it without a word, and from then on every start
 * re-walked the whole HMAC chain (800+ MB).
 *
 * WHAT IT IS NOW. Journal lines are cut into segments of `SEGMENT_LINES`. A
 * complete segment is written ONCE to `events.index-segments/seg-<n>.json`: the
 * positions of the lines it covers, the run ids that first appear in it, and the
 * summary of every run whose LAST event (when it was sealed) lies in it. The
 * checkpoint keeps only a bounded head: the frontier, the verdict, the id
 * counters, the rolling digest of the sealed segments, and the unsealed tail
 * (fewer than `SEGMENT_LINES` lines). Its size depends on the tail, never on how
 * many runs or events came before.
 *
 * WHY THE TRUST MODEL IS UNCHANGED. Each segment is MAC'd under the journal's
 * audit key and bound to its log id and line range; the head chains every
 * segment's SHA-256 into one digest and the head itself is MAC'd exactly like the
 * old checkpoint, under the same freshness gate (committed-version fingerprint).
 * A segment that is missing, altered, swapped or from another generation fails
 * the digest, is REPORTED, and is never used: the reader instead re-walks the
 * committed prefix the head names, verifying the HMAC chain line by line, which
 * is the walk the old miss path took. Derived state, as before -- nothing here is
 * history, and nothing here authorises anything.
 *
 * WHY STARTUP IS BOUNDED. Opening reads the head only. `runs`, `summaries` and
 * `runIds` of a restored index are materialised from the segments the first time
 * anything touches them (a projection, a per-run read, an append), not at open.
 * The desktop reads them off the request path first, at its start (#124:
 * `prepareCodevalancheAgentDurableEventLogSealedIndex`).
 *
 * WHY A RUN'S SUMMARY CAN LIVE IN AN OLD SEGMENT. Merging takes, per run, the
 * summary of the LAST source (segment order, then the tail) that carries one. A
 * summary is written where the run's last event lay when it was sealed; if the
 * run later received events, a later source carries its newer summary and wins.
 * The merged summary's `eventCount` must equal the run's merged positions, or
 * the whole sealed state is refused.
 */

export const CODEVALANCHE_AGENT_DURABLE_EVENT_LOG_SEGMENT_LINES = 2048

const SEGMENT_SCHEMA = "codevalanche.event-log-index-segment@1"
const SEGMENT_DIRECTORY = "events.index-segments"
const SEGMENT_MAX_BYTES = 64 * 1024 * 1024
const MIN_SEGMENT_LINES = 64
const MAX_SEGMENT_LINES = 1 << 20

/** One run's positions inside one segment (or the tail), as five parallel arrays. */
type CodevalancheAgentDurableEventLogSealedPositions = [
  runId: string,
  byteOffsets: number[],
  byteLengths: number[],
  seqs: number[],
  lineNumbers: number[],
]

/** Everything after the last sealed segment. Bounded by `SEGMENT_LINES` lines. */
export type CodevalancheAgentDurableEventLogSealedTail = {
  runIds: string[]
  runs: CodevalancheAgentDurableEventLogSealedPositions[]
  summaries: CodevalancheAgentDurableRunSummary[]
}

type SegmentPayload = CodevalancheAgentDurableEventLogSealedTail & {
  schema: string
  logId: string
  ordinal: number
  firstLine: number
  lastLine: number
}

type Materialized = Pick<CodevalancheAgentDurableEventLogIndex, "runs" | "summaries" | "runIds">

type Slice = { entry: CodevalancheAgentDurableEventLogRunIndexEntry; from: number; to: number }
type Bucket = { runIds: string[]; runs: Slice[]; summaries: CodevalancheAgentDurableRunSummary[] }

function resolveCodevalancheAgentDurableEventLogSegmentPath(
  paths: CodevalancheAgentDurableEventLogPaths,
  ordinal: number,
): string {
  return path.join(paths.rootDir, SEGMENT_DIRECTORY, `seg-${String(ordinal).padStart(8, "0")}.json`)
}

/**
 * Writes every complete segment the index has that the disk does not, and
 * returns the sealing the next head records plus the tail it must carry.
 *
 * With a known `index.sealing` only the segments after it are written (the
 * append path at quiescence). Without one -- an index from a fresh walk, or from
 * a legacy checkpoint -- every complete segment is sealed again; a file whose
 * bytes already match is left alone. Call under the append lock.
 */
export function sealCodevalancheAgentDurableEventLogIndex(input: {
  paths: CodevalancheAgentDurableEventLogPaths
  manifest: CodevalancheAgentDurableEventLogManifest
  index: CodevalancheAgentDurableEventLogIndex
  secret: string
}): { sealing: CodevalancheAgentDurableEventLogIndexSealing; tail: CodevalancheAgentDurableEventLogSealedTail } {
  const segmentLines = CODEVALANCHE_AGENT_DURABLE_EVENT_LOG_SEGMENT_LINES
  const logId = input.manifest.audit?.logId
  if (!logId) throw new Error("codevalanche_agent_event_log_seal_requires_signed_manifest")
  const frontier = input.index.frontier.verifiedLineCount
  const count = Math.floor(frontier / segmentLines)
  // Materialise BEFORE reading the sealing: a restored index whose segments do
  // not load drops its sealing on the way (and is rebuilt by a verified walk),
  // so it must be sealed again from the start, not chained onto those segments.
  void input.index.runIds
  const known = input.index.sealing
  const resume = known && known.segmentLines === segmentLines && Number.isSafeInteger(known.count)
    && known.count >= 0 && known.count <= count ? known : null
  const start = resume ? resume.count : 0
  const { buckets, tail } = partitionCodevalancheAgentDurableEventLogIndex(input.index, start * segmentLines, count * segmentLines)
  let digest = resume ? resume.digest : null
  for (let ordinal = start; ordinal < count; ordinal += 1) {
    const bucket = buckets.get(ordinal)
    if (!bucket) throw new Error(`codevalanche_agent_event_log_segment_empty:${ordinal}`)
    const payload = JSON.stringify({
      schema: SEGMENT_SCHEMA,
      logId,
      ordinal,
      firstLine: ordinal * segmentLines + 1,
      lastLine: (ordinal + 1) * segmentLines,
      runIds: bucket.runIds,
      runs: bucket.runs.map(toPositions),
      summaries: bucket.summaries.map(canonicalSummary),
    } satisfies SegmentPayload)
    const bytes = Buffer.from(`${SEGMENT_SCHEMA} ${sign(payload, input.secret)}\n${payload}\n`, "utf8")
    writeSegmentIfChanged(input.paths, ordinal, bytes)
    digest = rollDigest(digest, ordinal, bytes)
  }
  return { sealing: { segmentLines, count, digest }, tail }
}

/**
 * An index restored from a bounded checkpoint head. `runs`, `summaries` and
 * `runIds` are materialised on first touch from the sealed segments plus the
 * tail; until then nothing but the head has been read.
 */
export function restoreCodevalancheAgentDurableEventLogSealedIndex(input: {
  paths: CodevalancheAgentDurableEventLogPaths
  manifest: CodevalancheAgentDurableEventLogManifest
  base: Omit<CodevalancheAgentDurableEventLogIndex, "runs" | "summaries" | "runIds" | "sealing">
  sealing: CodevalancheAgentDurableEventLogIndexSealing
  tail: CodevalancheAgentDurableEventLogSealedTail
}): CodevalancheAgentDurableEventLogIndex {
  const index = { ...input.base, sealing: { ...input.sealing } } as CodevalancheAgentDurableEventLogIndex
  const frontier = { ...input.base.frontier }
  const sealed: SealedSource = { paths: input.paths, manifest: input.manifest, sealing: input.sealing, tail: input.tail, frontierLines: frontier.verifiedLineCount }
  const install = defineLazyMembers(index, () => {
    try {
      return materializeSealed(sealed)
    } catch (error) {
      reportCodevalancheAgentDurableEventLogIssue({
        code: "sealed_index_unavailable",
        reason: error instanceof Error ? error.message : String(error),
        rootDir: input.paths.rootDir,
        fallback: "verified_prefix_walk",
      })
      // The segments on disk do not describe this head; the next checkpoint
      // seals every segment again instead of chaining onto them.
      delete index.sealing
      return walkCommittedPrefix(input.paths, input.manifest, frontier)
    }
  })
  PENDING_SEALED.set(index, { ...sealed, install })
  return index
}

/**
 * #124: a restored index's sealed segments, read and verified OFF the request path.
 *
 * Since #93 the first touch of a restored index read every segment synchronously
 * (the owner's journal: 133 files, 7.4 MB, 575 ms of `journal` in the first
 * GET runs after each start). This reads the SAME files with `fs.promises`,
 * verifies them in order with the SAME checks (`acceptSegment`, `finishSealed`),
 * yields to the event loop between slices of at most `PREPARE_SLICE_MS`, and
 * installs the result only while the index is still untouched. On any failure
 * it installs nothing: the first synchronous touch then takes its own reported
 * fallback, exactly as before. Never rejects; reads no journal or audit bytes.
 */
export function prepareCodevalancheAgentDurableEventLogSealedIndex(index: CodevalancheAgentDurableEventLogIndex): Promise<void> {
  const pending = PENDING_SEALED.get(index)
  if (!pending || isCodevalancheAgentDurableEventLogIndexMaterialized(index)) return Promise.resolve()
  let preparing = PREPARING_SEALED.get(index)
  if (!preparing) {
    preparing = materializeSealedAsync(pending).then(pending.install, () => undefined)
    PREPARING_SEALED.set(index, preparing)
  }
  return preparing
}

/** False while a restored index has not yet read its sealed segments. */
function isCodevalancheAgentDurableEventLogIndexMaterialized(index: CodevalancheAgentDurableEventLogIndex): boolean {
  return typeof Object.getOwnPropertyDescriptor(index, "runs")?.get !== "function"
}

/** Shapes a checkpoint-supplied summary the way the walk folds one (legacy fields included). */
export function normalizeCodevalancheAgentDurableRunSummary(summary: CodevalancheAgentDurableRunSummary): CodevalancheAgentDurableRunSummary {
  if (Array.isArray(summary.pendingApprovalIds) && summary.pendingUserQuestionId !== undefined) {
    // The only @1 writer that emitted these fields folded them from exact
    // authenticated events, before this explicit marker was introduced.
    // Preserve an explicitly persisted false: it means a legacy summary
    // has not yet been replayed. Only the intermediate writer that emitted
    // fields but no marker is promoted to known.
    if (summary.attentionStateKnown !== false) summary.attentionStateKnown = true
  } else {
    summary.pendingApprovalIds = []
    summary.pendingUserQuestionId = null
    summary.attentionStateKnown = false
  }
  return summary
}

/** Validates a tail as read from an authenticated head; throws on any shape it did not write. */
export function parseCodevalancheAgentDurableEventLogSealedTail(value: unknown): CodevalancheAgentDurableEventLogSealedTail {
  const tail = value as CodevalancheAgentDurableEventLogSealedTail | null
  if (!tail || !Array.isArray(tail.runIds) || !Array.isArray(tail.runs) || !Array.isArray(tail.summaries)
    || !tail.runIds.every((runId) => typeof runId === "string" && runId)) {
    throw new Error("codevalanche_agent_event_log_sealed_tail_invalid")
  }
  return tail
}

/** Validates a sealing as read from an authenticated head against the frontier it claims to precede. */
export function parseCodevalancheAgentDurableEventLogSealing(value: unknown, frontierLines: number): CodevalancheAgentDurableEventLogIndexSealing {
  const sealing = value as CodevalancheAgentDurableEventLogIndexSealing | null
  if (!sealing || !Number.isSafeInteger(sealing.segmentLines) || sealing.segmentLines < MIN_SEGMENT_LINES
    || sealing.segmentLines > MAX_SEGMENT_LINES || !Number.isSafeInteger(sealing.count) || sealing.count < 0
    || sealing.count * sealing.segmentLines > frontierLines
    || (sealing.count === 0 ? sealing.digest !== null : typeof sealing.digest !== "string" || !/^[a-f0-9]{64}$/.test(sealing.digest))) {
    throw new Error("codevalanche_agent_event_log_sealing_invalid")
  }
  return { segmentLines: sealing.segmentLines, count: sealing.count, digest: sealing.digest }
}

function partitionCodevalancheAgentDurableEventLogIndex(
  index: CodevalancheAgentDurableEventLogIndex,
  fromLine: number,
  sealedLines: number,
): { buckets: Map<number, Bucket>; tail: CodevalancheAgentDurableEventLogSealedTail } {
  const segmentLines = CODEVALANCHE_AGENT_DURABLE_EVENT_LOG_SEGMENT_LINES
  const buckets = new Map<number, Bucket>()
  const bucketOf = (ordinal: number) => {
    let bucket = buckets.get(ordinal)
    if (!bucket) {
      bucket = { runIds: [], runs: [], summaries: [] }
      buckets.set(ordinal, bucket)
    }
    return bucket
  }
  const ordinalOf = (line: number) => Math.floor((line - 1) / segmentLines)
  const tailSlices: Slice[] = []
  const tailSummaries: CodevalancheAgentDurableRunSummary[] = []
  const tailRunIds: string[] = []
  for (const runId of index.runIds) {
    const entry = index.runs.get(runId)
    const summary = index.summaries.get(runId)
    const lines = entry?.lineNumbers ?? []
    if (!entry || !summary || lines.length === 0) throw new Error(`codevalanche_agent_event_log_index_incomplete:${runId}`)
    const firstLine = lines[0] as number
    const lastLine = lines[lines.length - 1] as number
    // Nothing of this run lies past what is already sealed.
    if (lastLine <= fromLine) continue
    if (firstLine > sealedLines) tailRunIds.push(runId)
    else if (firstLine > fromLine) bucketOf(ordinalOf(firstLine)).runIds.push(runId)
    if (lastLine > sealedLines) tailSummaries.push(summary)
    else bucketOf(ordinalOf(lastLine)).summaries.push(summary)
    let position = firstPositionAfter(lines, fromLine)
    while (position < lines.length) {
      const line = lines[position] as number
      if (line > sealedLines) {
        tailSlices.push({ entry, from: position, to: lines.length })
        break
      }
      const ordinal = ordinalOf(line)
      const end = Math.min(lines.length, firstPositionAfter(lines, (ordinal + 1) * segmentLines))
      bucketOf(ordinal).runs.push({ entry, from: position, to: end })
      position = end
    }
  }
  // Journal order inside every part, so the bytes depend on the journal alone.
  const byFirstLine = (left: Slice, right: Slice) => (left.entry.lineNumbers[left.from] as number) - (right.entry.lineNumbers[right.from] as number)
  const lastLineOf = (summary: CodevalancheAgentDurableRunSummary) => {
    const lines = index.runs.get(summary.runId)?.lineNumbers ?? []
    return lines[lines.length - 1] as number
  }
  const byLastLine = (left: CodevalancheAgentDurableRunSummary, right: CodevalancheAgentDurableRunSummary) => lastLineOf(left) - lastLineOf(right)
  for (const bucket of buckets.values()) {
    bucket.runs.sort(byFirstLine)
    bucket.summaries.sort(byLastLine)
  }
  return {
    buckets,
    tail: {
      runIds: tailRunIds,
      runs: tailSlices.sort(byFirstLine).map(toPositions),
      summaries: tailSummaries.sort(byLastLine).map(canonicalSummary),
    },
  }
}

type SealedSource = {
  paths: CodevalancheAgentDurableEventLogPaths
  manifest: CodevalancheAgentDurableEventLogManifest
  sealing: CodevalancheAgentDurableEventLogIndexSealing
  tail: CodevalancheAgentDurableEventLogSealedTail
  frontierLines: number
}
type SealedMerge = { merged: Materialized; secret: string; logId: string; digest: string | null }

const PENDING_SEALED = new WeakMap<CodevalancheAgentDurableEventLogIndex, SealedSource & { install: (loaded: Materialized) => void }>()
const PREPARING_SEALED = new WeakMap<CodevalancheAgentDurableEventLogIndex, Promise<void>>()
const PREPARE_READS_IN_FLIGHT = 16
const PREPARE_SLICE_MS = 8

function materializeSealed(source: SealedSource): Materialized {
  const merge = openSealedMerge(source)
  for (let ordinal = 0; ordinal < source.sealing.count; ordinal += 1) {
    const filePath = resolveCodevalancheAgentDurableEventLogSegmentPath(source.paths, ordinal)
    assertSegmentFile(fs.lstatSync(/*turbopackIgnore: true*/ filePath), ordinal)
    acceptSegment(merge, source.sealing, ordinal, fs.readFileSync(/*turbopackIgnore: true*/ filePath))
  }
  return finishSealed(merge, source)
}

async function materializeSealedAsync(source: SealedSource): Promise<Materialized> {
  const merge = openSealedMerge(source)
  const count = source.sealing.count
  const reads: Array<Promise<Buffer> | undefined> = []
  const start = (ordinal: number) => {
    if (ordinal >= count) return
    const filePath = resolveCodevalancheAgentDurableEventLogSegmentPath(source.paths, ordinal)
    const read = fs.promises.lstat(/*turbopackIgnore: true*/ filePath)
      .then((stat) => { assertSegmentFile(stat, ordinal); return fs.promises.readFile(/*turbopackIgnore: true*/ filePath) })
    // A read started ahead of a segment that already failed is never awaited.
    read.catch(() => undefined)
    reads[ordinal] = read
  }
  for (let ordinal = 0; ordinal < PREPARE_READS_IN_FLIGHT; ordinal += 1) start(ordinal)
  let sliceStartedAt = performance.now()
  for (let ordinal = 0; ordinal < count; ordinal += 1) {
    const bytes = await (reads[ordinal] as Promise<Buffer>)
    reads[ordinal] = undefined
    start(ordinal + PREPARE_READS_IN_FLIGHT)
    acceptSegment(merge, source.sealing, ordinal, bytes)
    if (performance.now() - sliceStartedAt >= PREPARE_SLICE_MS) {
      await new Promise<void>((resolve) => setImmediate(resolve))
      sliceStartedAt = performance.now()
    }
  }
  return finishSealed(merge, source)
}

function openSealedMerge(source: SealedSource): SealedMerge {
  const logId = source.manifest.audit?.logId
  if (!logId) throw new Error("codevalanche_agent_event_log_sealed_requires_signed_manifest")
  const secret = source.sealing.count > 0 ? readSecretFor(source.paths, source.manifest) : ""
  return { merged: { runs: new Map(), summaries: new Map(), runIds: [] }, secret, logId, digest: null }
}

function assertSegmentFile(stat: fs.Stats, ordinal: number): void {
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > SEGMENT_MAX_BYTES) {
    throw new Error(`codevalanche_agent_event_log_segment_unreadable:${ordinal}`)
  }
}

/** One segment, in ordinal order: digest, MAC, identity, then its positions. */
function acceptSegment(merge: SealedMerge, sealing: CodevalancheAgentDurableEventLogIndexSealing, ordinal: number, bytes: Buffer): void {
  merge.digest = rollDigest(merge.digest, ordinal, bytes)
  const payload = parseSegment(bytes, merge.secret, ordinal)
  if (payload.logId !== merge.logId || payload.ordinal !== ordinal || payload.firstLine !== ordinal * sealing.segmentLines + 1
    || payload.lastLine !== (ordinal + 1) * sealing.segmentLines) {
    throw new Error(`codevalanche_agent_event_log_segment_identity_mismatch:${ordinal}`)
  }
  absorb(merge.merged, payload, payload.firstLine - 1, payload.lastLine)
}

function finishSealed(merge: SealedMerge, source: SealedSource): Materialized {
  const { merged } = merge
  if (merge.digest !== source.sealing.digest) throw new Error("codevalanche_agent_event_log_sealed_digest_mismatch")
  absorb(merged, source.tail, source.sealing.count * source.sealing.segmentLines, source.frontierLines)
  if (merged.runs.size !== merged.runIds.length || merged.summaries.size !== merged.runIds.length) {
    throw new Error("codevalanche_agent_event_log_sealed_runs_incomplete")
  }
  for (const runId of merged.runIds) {
    const entry = merged.runs.get(runId) as CodevalancheAgentDurableEventLogRunIndexEntry
    if (entry.lineNumbers.length === 0 || merged.summaries.get(runId)?.eventCount !== entry.lineNumbers.length) {
      throw new Error(`codevalanche_agent_event_log_sealed_summary_mismatch:${runId}`)
    }
  }
  return merged
}

/** Folds one sealed part into the merge, refusing any line outside (low, high] or claimed twice. */
function absorb(merged: Materialized, part: CodevalancheAgentDurableEventLogSealedTail, low: number, high: number): void {
  for (const runId of part.runIds) {
    if (typeof runId !== "string" || !runId || merged.runs.has(runId)) throw new Error("codevalanche_agent_event_log_sealed_run_id_invalid")
    merged.runIds.push(runId)
    merged.runs.set(runId, { runId, byteOffsets: [], byteLengths: [], seqs: [], lineNumbers: [] })
  }
  const claimed = new Uint8Array(Math.max(0, high - low))
  let positions = 0
  for (const row of part.runs) {
    const [runId, byteOffsets, byteLengths, seqs, lineNumbers] = Array.isArray(row) ? row : []
    const entry = typeof runId === "string" ? merged.runs.get(runId) : undefined
    const length = Array.isArray(lineNumbers) ? lineNumbers.length : -1
    if (!entry || !lineNumbers || length <= 0 || !Array.isArray(byteOffsets) || !Array.isArray(byteLengths) || !Array.isArray(seqs)
      || byteOffsets.length !== length || byteLengths.length !== length || seqs.length !== length) {
      throw new Error("codevalanche_agent_event_log_sealed_positions_invalid")
    }
    let previous = entry.lineNumbers.length > 0 ? entry.lineNumbers[entry.lineNumbers.length - 1] as number : 0
    for (let position = 0; position < length; position += 1) {
      const line = lineNumbers[position]
      const offset = byteOffsets[position]
      const byteLength = byteLengths[position]
      const seq = seqs[position]
      if (!Number.isSafeInteger(line) || line <= low || line > high || line <= previous || claimed[line - low - 1] === 1
        || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(byteLength) || byteLength < 0
        || !Number.isSafeInteger(seq)) {
        throw new Error("codevalanche_agent_event_log_sealed_positions_invalid")
      }
      claimed[line - low - 1] = 1
      previous = line
      entry.byteOffsets.push(offset)
      entry.byteLengths.push(byteLength)
      entry.seqs.push(seq)
      entry.lineNumbers.push(line)
    }
    positions += length
  }
  // Every line of the part is someone's, exactly once.
  if (positions !== high - low) throw new Error("codevalanche_agent_event_log_sealed_lines_incomplete")
  for (const summary of part.summaries) {
    if (!summary || typeof summary !== "object" || typeof summary.runId !== "string" || !merged.runs.has(summary.runId)
      || !Number.isSafeInteger(summary.eventCount)) {
      throw new Error("codevalanche_agent_event_log_sealed_summary_invalid")
    }
    merged.summaries.set(summary.runId, normalizeCodevalancheAgentDurableRunSummary({ ...summary }))
  }
}

/**
 * The miss path, taken from inside a restored index: walk the committed prefix
 * the authenticated head names, verifying the HMAC chain exactly as a cold open
 * does, and require it to end at the head's own count and MAC.
 */
function walkCommittedPrefix(
  paths: CodevalancheAgentDurableEventLogPaths,
  manifest: CodevalancheAgentDurableEventLogManifest,
  frontier: CodevalancheAgentDurableEventLogIndex["frontier"],
): Materialized {
  const head = buildCodevalancheAgentDurableEventLogHead({
    paths,
    manifest,
    eventCount: frontier.verifiedLineCount,
    lastMac: frontier.lastMac,
    eventsBytes: frontier.eventsBytes,
    auditBytes: frontier.auditBytes,
  })
  const walked = verifyCodevalancheAgentDurableEventLogAuditStreaming({ paths, manifest, buildIndex: true, committedPrefix: head })
  const verification = walked.verification
  if (!walked.index || !verification.verified || verification.state !== "clean"
    || walked.index.totalEventCount !== frontier.verifiedLineCount || walked.index.frontier.lastMac !== frontier.lastMac) {
    throw new Error(`codevalanche_agent_event_log_sealed_index_unrecoverable:${verification.state}:${verification.reason || "unknown"}`)
  }
  return { runs: walked.index.runs, summaries: walked.index.summaries, runIds: walked.index.runIds }
}

/**
 * Replaces `runs`, `summaries` and `runIds` with accessors that materialise all
 * three on first touch and then become plain data properties again. Returns
 * `install`, which settles them from an already-verified load while untouched.
 */
function defineLazyMembers(index: CodevalancheAgentDurableEventLogIndex, load: () => Materialized): (loaded: Materialized) => void {
  const keys = ["runs", "summaries", "runIds"] as const
  let loaded: Materialized | null = null
  const install = (value: Materialized) => {
    if (loaded) return
    loaded = value
    for (const key of keys) {
      Object.defineProperty(index, key, { value: value[key], writable: true, enumerable: true, configurable: true })
    }
  }
  const materialize = (): Materialized => {
    if (!loaded) install(load())
    return loaded as Materialized
  }
  for (const key of keys) {
    Object.defineProperty(index, key, {
      enumerable: true,
      configurable: true,
      get: () => materialize()[key],
      set: (value: unknown) => {
        materialize()
        Object.defineProperty(index, key, { value, writable: true, enumerable: true, configurable: true })
      },
    })
  }
  return install
}

function parseSegment(bytes: Buffer, secret: string, ordinal: number): SegmentPayload {
  const text = bytes.toString("utf8")
  const newline = text.indexOf("\n")
  const header = newline < 0 ? "" : text.slice(0, newline)
  const match = /^(\S+) ([a-f0-9]{64})$/.exec(header)
  const payloadText = newline < 0 ? "" : text.slice(newline + 1).replace(/\n$/, "")
  if (!match || match[1] !== SEGMENT_SCHEMA) throw new Error(`codevalanche_agent_event_log_segment_header_invalid:${ordinal}`)
  const expected = Buffer.from(sign(payloadText, secret), "hex")
  if (!timingSafeEqual(expected, Buffer.from(match[2] as string, "hex"))) {
    throw new Error(`codevalanche_agent_event_log_segment_mac_mismatch:${ordinal}`)
  }
  const payload = JSON.parse(payloadText) as SegmentPayload
  if (payload?.schema !== SEGMENT_SCHEMA) throw new Error(`codevalanche_agent_event_log_segment_schema_invalid:${ordinal}`)
  parseCodevalancheAgentDurableEventLogSealedTail(payload)
  return payload
}

function writeSegmentIfChanged(paths: CodevalancheAgentDurableEventLogPaths, ordinal: number, bytes: Buffer): void {
  const destination = resolveCodevalancheAgentDurableEventLogSegmentPath(paths, ordinal)
  try {
    const stat = fs.lstatSync(/*turbopackIgnore: true*/ destination)
    if (stat.isFile() && !stat.isSymbolicLink() && stat.size === bytes.length
      && fs.readFileSync(/*turbopackIgnore: true*/ destination).equals(bytes)) return
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error
  }
  const temporary = prepareContainedWriteUnderRootSync({
    containmentRoot: paths.rootDir, filePath: `${destination}.${process.pid}.${randomUUID()}.tmp`,
    refusalLabel: "Codevalanche event index segment", createParentDirectory: true,
  })
  let published = false
  try {
    // Durable before any head can name it: a head is never written over a
    // segment the disk might still lose.
    createExclusiveFileSync(/*turbopackIgnore: true*/ temporary, bytes, { mode: 0o600 })
    const contained = prepareContainedWriteUnderRootSync({
      containmentRoot: paths.rootDir, filePath: destination,
      refusalLabel: "Codevalanche event index segment", createParentDirectory: false,
    })
    moveEntrySync(temporary, contained)
    published = true
  } finally {
    if (!published) fs.rmSync(/*turbopackIgnore: true*/ temporary, { force: true })
  }
}

function toPositions(slice: Slice): CodevalancheAgentDurableEventLogSealedPositions {
  const { entry, from, to } = slice
  return [
    entry.runId,
    entry.byteOffsets.slice(from, to),
    entry.byteLengths.slice(from, to),
    entry.seqs.slice(from, to),
    entry.lineNumbers.slice(from, to),
  ]
}

/** A fixed key order, so a segment's bytes depend on the journal and not on how a summary was built. */
function canonicalSummary(summary: CodevalancheAgentDurableRunSummary): CodevalancheAgentDurableRunSummary {
  return {
    runId: summary.runId,
    eventCount: summary.eventCount,
    firstSeq: summary.firstSeq,
    lastSeq: summary.lastSeq,
    firstTs: summary.firstTs,
    lastTs: summary.lastTs,
    lastKind: summary.lastKind,
    terminal: summary.terminal,
    startedAt: summary.startedAt,
    workspaceId: summary.workspaceId,
    workspaceRootRef: summary.workspaceRootRef,
    conversationId: summary.conversationId,
    pendingApprovalIds: [...(summary.pendingApprovalIds ?? [])],
    pendingUserQuestionId: summary.pendingUserQuestionId ?? null,
    attentionStateKnown: summary.attentionStateKnown,
    authorizationLineNumber: summary.authorizationLineNumber,
  }
}

function firstPositionAfter(lines: readonly number[], line: number): number {
  let low = 0
  let high = lines.length
  while (low < high) {
    const middle = (low + high) >> 1
    if ((lines[middle] as number) <= line) low = middle + 1
    else high = middle
  }
  return low
}

function rollDigest(previous: string | null, ordinal: number, bytes: Buffer): string {
  const own = createHash("sha256").update(bytes).digest("hex")
  return createHash("sha256").update(`${previous ?? "genesis"}:${ordinal}:${own}`).digest("hex")
}

function sign(payload: string, secret: string): string {
  return createHmac("sha256", secret).update(`${SEGMENT_SCHEMA}\0`).update(payload).digest("hex")
}

function readSecretFor(paths: CodevalancheAgentDurableEventLogPaths, manifest: CodevalancheAgentDurableEventLogManifest): string {
  const audit = manifest.audit
  if (!audit) throw new Error("codevalanche_agent_event_log_sealed_requires_signed_manifest")
  return readCodevalancheAgentDurableEventLogAuditSecret(paths, manifest, audit.keyId)
}
