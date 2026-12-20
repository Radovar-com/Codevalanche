import fs from "node:fs"

import { fileSizeOrZero } from "./codevalancheAgentDurableEventLogFileUtils.ts"
import {
  captureCodevalancheAgentDurableEventLogCacheVersion,
  captureCodevalancheAgentDurableEventLogCacheVersionAfterAppend,
  readCodevalancheAgentDurableEventLogCommittedArtifacts,
  type CodevalancheAgentDurableEventLogCommittedArtifacts,
} from "./codevalancheAgentDurableEventLogCacheVersion.ts"
import { readCodevalancheAgentDurableEventLogManifestAtPaths } from "./codevalancheAgentDurableEventLogInitialization.ts"
import { readCodevalancheAgentDurableEventLogCheckpoint } from "./codevalancheAgentDurableEventLogCheckpoint.ts"
import { measureCodevalancheStartupWork } from "../observability/codevalancheStartupWork.ts"
import {
  buildCodevalancheAgentEventLogNotCleanError,
  isCodevalancheAgentEventLogVerificationVerifiedClean,
} from "./codevalancheAgentDurableEventLogVerification.ts"
import { extendCodevalancheAgentDurableEventLogIndexTail } from "./codevalancheAgentDurableEventLogIndexTail.ts"
import {
  readCodevalancheAgentDurableEventLogIndexedEvents,
  recordCodevalancheAgentDurableEventLogIndexAppend,
  verifyCodevalancheAgentDurableEventLogAuditStreaming,
  type CodevalancheAgentDurableEventLogIndex,
} from "./codevalancheAgentDurableEventLogIndex.ts"
import {
  clearCodevalancheAgentDurableEventLogResidentCache,
  createCodevalancheAgentDurableEventLogResidentCache,
  freezeCodevalancheAgentDurableEventValue,
  pinCodevalancheAgentDurableEventLogResidentRun,
  readCodevalancheAgentDurableEventLogResidentRunEvents,
  recordCodevalancheAgentDurableEventLogResidentAppend,
  unpinCodevalancheAgentDurableEventLogResidentRun,
  type CodevalancheAgentDurableEventLogResidentCache,
} from "./codevalancheAgentDurableEventLogResidentCache.ts"
import {
  advanceCodevalancheAgentEventLogValidationState,
  foldCodevalancheAgentEventLogValidationState,
  type CodevalancheAgentEventLogValidationState,
} from "./codevalancheAgentEventLogValidation.ts"
import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"
import type { CodevalancheAgentImmutableRunSnapshot } from "./codevalancheAgentEventStore.ts"
import type {
  CodevalancheAgentDurableEventLogManifest,
  CodevalancheAgentDurableEventLogPaths,
} from "./codevalancheAgentDurableEventLog.ts"

export { readCodevalancheAgentDurableEventLogCommittedVersion } from "./codevalancheAgentDurableEventLogCacheVersion.ts"

/**
 * How many runs keep their append-gate fold between appends. A fold holds no
 * event -- only ids, flags and each operation's latest envelope -- and a run
 * that loses its fold pays one read of its events at its next append, so this
 * is a memory ceiling, never a correctness one.
 */
export const CODEVALANCHE_AGENT_DURABLE_EVENT_LOG_VALIDATION_RUN_LIMIT = 64

/**
 * Why the index had to be rebuilt, and what that cost.
 *
 * The plan's 5C.3 requirement is that reconciliation be a MARKED path with its
 * own cost, not something hidden inside every status read. Rebuilding on demand
 * is still required for correctness -- an index whose artifacts moved must never
 * be served -- so what is fixed here is the hiding: every rebuild is counted and
 * the last one is described, and a caller that wants to report "this beat paid
 * for a reconciliation" can.
 *
 *  - `absent`: no index at all, which is the first read of a process.
 *  - `version-changed`: the artifacts moved under us -- another writer landed.
 *  - `strict-external-key`: the manifest keeps its key outside the log, so
 *    every mutation re-verifies by policy.
 *  - `invalidated`: a previous operation dropped the index rather than risk
 *    serving a stale one.
 */
export type CodevalancheAgentDurableEventLogReconciliationReason =
  | "absent"
  | "version-changed"
  | "strict-external-key"
  | "invalidated"

export type CodevalancheAgentDurableEventLogReconciliation = {
  reason: CodevalancheAgentDurableEventLogReconciliationReason
  durationMs: number
  verifiedLineCount: number
  eventsBytes: number
  auditBytes: number
}

/**
 * The store's hot state, after Lot 5.
 *
 * It used to be every event of the journal, as frozen objects, held forever:
 * 575 MB resident on the reference profile. It is now the per-run INDEX -- the
 * positions a verified chain walk recorded -- plus a byte-budgeted set of runs
 * whose events are currently in memory, plus a weakly-held memo of the last
 * whole-journal read. The index is what makes a read cheap; the resident set is
 * what makes a repeated per-run read cheap; neither is the history, and both are
 * rebuilt from the journal whenever the journal says it moved.
 *
 * `hydrated`, `committedVersion`, `verifiedLineCount` and `lastMac` keep their
 * old meanings, because the append path's coherence check is unchanged: an
 * index whose `committedVersion` no longer matches the artifacts is discarded,
 * not repaired.
 */
export type CodevalancheAgentDurableEventLogAppendCache = {
  hydrated: boolean
  verifiedLineCount: number
  lastMac: string | null
  committedVersion: string | null
  poisoned: Error | null
  index: CodevalancheAgentDurableEventLogIndex | null
  resident: CodevalancheAgentDurableEventLogResidentCache
  /**
   * The last whole-journal read, held WEAKLY.
   *
   * A whole-journal `listImmutable()` is O(journal) and some paths take it more
   * than once in a request -- the queued-run receipt is deliberately re-read
   * three times so a concurrent writer is seen. Before Lot 5 the repeat was free
   * because the store held every event forever; that permanent 575 MB is what
   * Lot 5 removed. A weak reference keeps the repeat free while a caller is
   * still using it and lets the collector take it the moment nothing is, which
   * is the behaviour a cache is supposed to have and the vector never had.
   *
   * An append extends it only when it was taken at the version the append
   * started from (so it then holds exactly the committed journal again);
   * anything else drops it: an array missing a committed event is a wrong
   * answer, not a stale cache.
   */
  wholeJournal: WeakRef<CodevalancheAgentEvent[]> | null
  /** The committed version the whole-journal array matches. */
  wholeJournalVersion: string | null
  /**
   * A strong hold for a few seconds after each whole-journal read. A Projects
   * owner message reads the whole journal several times across awaits; held
   * only weakly, the collector took the 530k-record array between them and
   * every read re-parsed half a gigabyte (22 Oct 2026, ~100 s of CPU).
   */
  wholeJournalHold: { events: CodevalancheAgentEvent[]; until: number; timer: ReturnType<typeof setTimeout> | null } | null
  /** How many verified walks this cache has paid for since the process started. */
  reconciliations: number
  totalReconciliationMs: number
  lastReconciliation: CodevalancheAgentDurableEventLogReconciliation | null
  /** Set when something dropped the index; consumed by the next rebuild's reason. */
  invalidated: boolean
  /**
   * The append gate's fold of each run's committed events (lane C9).
   *
   * The append used to re-read the run it extends and validate all of it
   * again, on every append. A run's fold is built by ONE full validation the
   * first time it is appended to in this cache generation, then moved by one
   * event per COMMITTED append (`recordCodevalancheAgentDurableEventLogCacheAppend`,
   * from the bytes just written). It lives and dies with the index beside it:
   * anything that drops or re-adopts the index -- another writer, the strict
   * external-key policy, a failed record, a poisoned journal -- drops every
   * fold, and the next append of that run folds it from the journal again.
   */
  validation: Map<string, CodevalancheAgentEventLogValidationState>
  /** How many times a run was folded from its first event (one full validation each). */
  validationFolds: number
  /** How many times another writer's appends were verified from the frontier instead of a whole walk. */
  tailExtensions: number
}

export function createCodevalancheAgentDurableEventLogAppendCache(
  maxResidentBytes?: number,
): CodevalancheAgentDurableEventLogAppendCache {
  return {
    hydrated: false,
    verifiedLineCount: 0,
    lastMac: null,
    committedVersion: null,
    poisoned: null,
    index: null,
    resident: createCodevalancheAgentDurableEventLogResidentCache(maxResidentBytes),
    wholeJournal: null,
    wholeJournalVersion: null,
    wholeJournalHold: null,
    reconciliations: 0,
    totalReconciliationMs: 0,
    lastReconciliation: null,
    invalidated: false,
    validation: new Map(),
    validationFolds: 0,
    tailExtensions: 0,
  }
}

export function hydrateCodevalancheAgentDurableEventLogAppendCache(
  paths: CodevalancheAgentDurableEventLogPaths,
  cache: CodevalancheAgentDurableEventLogAppendCache,
  reason?: CodevalancheAgentDurableEventLogReconciliationReason,
): void {
  const resolvedReason: CodevalancheAgentDurableEventLogReconciliationReason = reason
    ?? (cache.invalidated ? "invalidated" : cache.index ? "version-changed" : "absent")
  const startedAt = Date.now()
  const manifest = fs.existsSync(/*turbopackIgnore: true*/ paths.manifestPath)
    ? readCodevalancheAgentDurableEventLogManifestAtPaths(paths)
    : null
  // Another writer only appended: verify and record just its new lines.
  if (resolvedReason === "version-changed" && manifest?.audit && cache.hydrated && cache.index && extendFromTail(paths, cache, manifest)) return
  // A changed artifact has already invalidated the old view. In particular,
  // failed verification must not leave a hydrated cache available for reuse.
  invalidateCodevalancheAgentDurableEventLogAppendCache(cache)
  // D2 (owner, 12 Oct 2026): another process -- the journal worker after a
  // preparation or an archive compaction, or a peer writer at quiescence --
  // may already have left an authenticated checkpoint for EXACTLY these
  // committed artifacts. Adopting it is what opening the journal already does
  // (`initializeLocked`); walking 270-740 MB on this thread instead is a
  // multi-second event-loop block. A stale, refused or external-key checkpoint
  // is a miss and the verified walk below runs, as before.
  const checkpoint = manifest?.audit && resolvedReason !== "strict-external-key"
    ? measureCodevalancheStartupWork("journalHydrationCheckpoint", () => readCodevalancheAgentDurableEventLogCheckpoint(paths, manifest))
    : null
  const walked = checkpoint
    ? { verification: checkpoint.verification, index: checkpoint.index }
    : measureCodevalancheStartupWork("journalHydrationWalk", () => verifyCodevalancheAgentDurableEventLogAuditStreaming({
      paths,
      manifest,
      buildIndex: true,
    }))
  if (!isCodevalancheAgentEventLogVerificationVerifiedClean(walked.verification) || !walked.index) {
    throw new Error(buildCodevalancheAgentEventLogNotCleanError(walked.verification))
  }
  // The version of the bytes the walk accepted, taken under the same lock. A
  // checkpoint was only adopted because its version IS the current one.
  if (!checkpoint) walked.index.committedVersion = captureCodevalancheAgentDurableEventLogCacheVersion(paths)
  adoptCodevalancheAgentDurableEventLogIndex(cache, walked.index, walked.verification.eventCount)
  cache.invalidated = false
  cache.reconciliations += 1
  const durationMs = Date.now() - startedAt
  cache.totalReconciliationMs += durationMs
  cache.lastReconciliation = {
    reason: resolvedReason,
    durationMs,
    verifiedLineCount: walked.index.frontier.verifiedLineCount,
    eventsBytes: walked.index.frontier.eventsBytes,
    auditBytes: walked.index.frontier.auditBytes,
  }
}

function extendFromTail(
  paths: CodevalancheAgentDurableEventLogPaths,
  cache: CodevalancheAgentDurableEventLogAppendCache,
  manifest: CodevalancheAgentDurableEventLogManifest,
): boolean {
  const committedVersion = captureCodevalancheAgentDurableEventLogCacheVersion(paths)
  const appended = committedVersion
    ? extendCodevalancheAgentDurableEventLogIndexTail({ paths, manifest, index: cache.index!, committedVersion })
    : null
  if (!appended) return false
  const index = cache.index!
  const versionBefore = cache.committedVersion
  for (const event of appended) {
    recordCodevalancheAgentDurableEventLogResidentAppend({ cache: cache.resident, runId: event.runId, event })
    // The append gate's fold is this process's own; another writer's events refold it.
    cache.validation.delete(event.runId)
  }
  cache.verifiedLineCount = index.frontier.verifiedLineCount
  cache.lastMac = index.frontier.lastMac
  extendWholeJournal(cache, versionBefore, committedVersion, appended)
  cache.committedVersion = committedVersion
  cache.tailExtensions += 1
  return true
}

/**
 * The append's view of the committed journal, taken under the append lock the
 * caller holds, with the cache brought coherent with it first.
 *
 * ONE pass over the head, the anchor and both journal files serves the
 * coherence check, the next head's byte bounds and the transaction's rollback
 * copies (`readCodevalancheAgentDurableEventLogCommittedArtifacts`). When the
 * cache does not describe those bytes -- or the key is external and is
 * re-verified on every append -- the cache is re-hydrated exactly as before,
 * and the committed state is taken again, as hydration left it.
 */
export function readCodevalancheAgentDurableEventLogCommittedForAppend(
  paths: CodevalancheAgentDurableEventLogPaths,
  cache: CodevalancheAgentDurableEventLogAppendCache,
  manifest: CodevalancheAgentDurableEventLogManifest,
): CodevalancheAgentDurableEventLogCommittedArtifacts {
  const committed = readCodevalancheAgentDurableEventLogCommittedArtifacts(paths)
  const strictExternalKeyVerification = manifest.audit?.keyStorage === "external_file"
  if (!strictExternalKeyVerification && cache.hydrated && committed.version === cache.committedVersion) return committed
  hydrateCodevalancheAgentDurableEventLogAppendCache(paths, cache, strictExternalKeyVerification ? "strict-external-key" : undefined)
  return readCodevalancheAgentDurableEventLogCommittedArtifacts(paths)
}

/**
 * Adopts an index a caller has ALREADY built under the lock it verified under.
 *
 * Opening an existing signed log walks the whole HMAC chain -- that walk is the
 * admission gate and cannot be skipped. Handing its index here is what keeps
 * the durable log walked once per open instead of twice: the same bytes, the
 * same walk, the same verdict, with the positions it recorded carried forward
 * instead of thrown away and recomputed microseconds later.
 */
export function adoptCodevalancheAgentDurableEventLogIndex(
  cache: CodevalancheAgentDurableEventLogAppendCache,
  index: CodevalancheAgentDurableEventLogIndex,
  verifiedLineCount: number,
): void {
  cache.index = index
  cache.verifiedLineCount = verifiedLineCount
  cache.lastMac = index.frontier.lastMac
  cache.committedVersion = index.committedVersion
  cache.hydrated = true
  dropWholeJournal(cache)
  clearCodevalancheAgentDurableEventLogResidentCache(cache.resident)
  cache.validation.clear()
}

export function recordCodevalancheAgentDurableEventLogCacheAppend(input: {
  cache: CodevalancheAgentDurableEventLogAppendCache
  paths: CodevalancheAgentDurableEventLogPaths
  eventLine: string
  lastMac: string
  /**
   * The head and anchor bytes the append just committed. Given, the version
   * is captured from them and fresh stats
   * (`captureCodevalancheAgentDurableEventLogCacheVersionAfterAppend`) instead
   * of re-reading both files; absent, the general capture runs, as before.
   */
  written?: { head: string; anchor: string }
}): void {
  const index = input.cache.index
  if (!index) throw new Error("codevalanche_agent_event_log_append_cache_not_indexed")
  const captured = input.written
    ? captureCodevalancheAgentDurableEventLogCacheVersionAfterAppend(input.paths, input.written)
    : null
  const committedVersion = captured ? captured.version : captureCodevalancheAgentDurableEventLogCacheVersion(input.paths)
  const event = freezeCodevalancheAgentDurableEventValue(JSON.parse(input.eventLine) as CodevalancheAgentEvent)
  // The line was written at the end of the file, under the append lock this
  // call still holds, so the file's size before the write IS the line's offset.
  const lineBytes = Buffer.byteLength(input.eventLine, "utf8")
  const eventsBytes = captured ? captured.eventsBytes : fileSizeOrZero(input.paths.eventsPath)
  const trailingNewline = input.eventLine.endsWith("\n") ? 1 : 0
  recordCodevalancheAgentDurableEventLogIndexAppend({
    index,
    event,
    byteOffset: eventsBytes - lineBytes,
    byteLength: lineBytes - trailingNewline,
    lastMac: input.lastMac,
    committedVersion,
    eventsBytes,
    auditBytes: captured ? captured.auditBytes : fileSizeOrZero(input.paths.auditPath),
  })
  recordCodevalancheAgentDurableEventLogResidentAppend({
    cache: input.cache.resident,
    runId: event.runId,
    event,
  })
  input.cache.verifiedLineCount += 1
  input.cache.lastMac = input.lastMac
  // The line went to the end of the file under the append lock, so a
  // whole-journal array taken at the version before it gains exactly this event.
  extendWholeJournal(input.cache, input.cache.committedVersion, committedVersion, [event])
  input.cache.committedVersion = committedVersion
  advanceCodevalancheAgentDurableEventLogRunValidation(input.cache, event)
}

/**
 * The append gate's fold of `runId`'s committed events, folded from the
 * journal the first time the run is appended to in this cache generation.
 *
 * Folding is the one full validation of the run: it reads the run's events
 * (from the resident set, or from the verified positions) exactly as the
 * append used to on EVERY append, and throws exactly what that validation
 * threw. What is returned is the store's own fold; a caller asks it through
 * `validateNextCodevalancheAgentEvent`, which never moves it.
 */
export function readCodevalancheAgentDurableEventLogRunValidation(
  cache: CodevalancheAgentDurableEventLogAppendCache,
  runId: string,
): CodevalancheAgentEventLogValidationState {
  const held = cache.validation.get(runId)
  if (held) {
    // Most recently appended to last, so the limit drops the run nobody has
    // written for longest.
    cache.validation.delete(runId)
    cache.validation.set(runId, held)
    return held
  }
  const index = requireIndex(cache)
  const events = readCodevalancheAgentDurableEventLogResidentRunEvents({ cache: cache.resident, index, runId })
  const folded = foldCodevalancheAgentEventLogValidationState(events)
  cache.validationFolds += 1
  cache.validation.set(runId, folded)
  for (const oldest of cache.validation.keys()) {
    if (cache.validation.size <= CODEVALANCHE_AGENT_DURABLE_EVENT_LOG_VALIDATION_RUN_LIMIT) break
    cache.validation.delete(oldest)
  }
  return folded
}

/**
 * Moves a run's fold by the event just committed -- the event as it was
 * WRITTEN (parsed back from its line), not the caller's object, because the
 * journal holds the line and the whole-log validation this replaces re-read
 * the line. A run that has ended loses its fold: every later append to it is
 * refused anyway, and refusing one reads the run again, as it always did.
 */
function advanceCodevalancheAgentDurableEventLogRunValidation(
  cache: CodevalancheAgentDurableEventLogAppendCache,
  event: CodevalancheAgentEvent,
): void {
  const validation = cache.validation.get(event.runId)
  if (!validation) return
  if (event.kind === "run.finished" || event.kind === "run.failed" || event.kind === "run.cancelled") {
    cache.validation.delete(event.runId)
    return
  }
  try {
    advanceCodevalancheAgentEventLogValidationState(validation, event)
  } catch {
    // The committed line does not fold (the caller's object passed, its JSON
    // does not). The fold is dropped rather than kept wrong; the next append
    // folds the run from the journal, which is what the old check did.
    cache.validation.delete(event.runId)
  }
}

/**
 * A journal whose rollback failed refuses every later operation; the folds
 * describe bytes nobody may append to any more.
 */
export function poisonCodevalancheAgentDurableEventLogAppendCache(
  cache: CodevalancheAgentDurableEventLogAppendCache,
  error: Error,
): void {
  cache.poisoned = error
  cache.validation.clear()
}

export function readCodevalancheAgentDurableEventLogCachedEvents(
  cache: CodevalancheAgentDurableEventLogAppendCache,
  runId?: string,
): CodevalancheAgentEvent[] {
  return structuredClone(readCodevalancheAgentDurableEventLogFrozenEvents(cache, runId))
}

/**
 * The same projection without the deep clone.
 *
 * Every record handed out here was frozen at ingestion, so a caller that only
 * reads cannot tell this apart from the cloned answer -- except in cost.
 * The ARRAY is still a copy, because callers filter, sort and pop it.
 *
 * With a run id this is bounded by the run and served from the resident set on
 * a repeat. Without one it is the WHOLE journal, and that is deliberately still
 * expensive: it is the read the frequent paths were migrated OFF, not a read
 * that was made cheap enough to keep taking. See
 * `codevalancheAgentDurableEventLogProjections.ts`.
 */
export function readCodevalancheAgentDurableEventLogFrozenEvents(
  cache: CodevalancheAgentDurableEventLogAppendCache,
  runId?: string,
): CodevalancheAgentEvent[] {
  const index = requireIndex(cache)
  if (runId !== undefined) {
    return readCodevalancheAgentDurableEventLogResidentRunEvents({ cache: cache.resident, index, runId }).slice()
  }
  const memoized = cache.wholeJournalVersion === cache.committedVersion ? cache.wholeJournal?.deref() : undefined
  if (memoized) {
    cache.resident.counters.hits += 1
    holdWholeJournal(cache, memoized)
    // The ARRAY is caller-owned -- callers filter, sort and pop it -- so a copy
    // of the container is handed out. The RECORDS are the same frozen objects,
    // which is what a repeated read is allowed to rely on.
    return memoized.slice()
  }
  cache.resident.counters.misses += 1
  const events = readCodevalancheAgentDurableEventLogIndexedEvents({ index }).events
    .map(freezeCodevalancheAgentDurableEventValue)
  // Weakly, so nothing keeps the journal alive once the request is over; the
  // short hold keeps it across the awaits of one request.
  cache.wholeJournal = new WeakRef(events)
  cache.wholeJournalVersion = cache.committedVersion
  holdWholeJournal(cache, events)
  return events.slice()
}

/**
 * The runs a caller names, at the committed version the cache holds NOW
 * (`CodevalancheAgentImmutableRunSnapshot`). The caller has made the cache
 * current first.
 *
 * Each run's event count is taken here, once, so later appends -- this
 * process's, or another writer's picked up by a later read -- never enter the
 * snapshot: appends only ever add to the end of a run. A run is read on first
 * use, from the resident set or its indexed positions, and remembered, so a
 * second read of it returns the same frozen records. Journal order between runs
 * comes from the index's line numbers, which is the order the walk verified.
 */
export function openCodevalancheAgentDurableEventLogRunSnapshot(
  cache: CodevalancheAgentDurableEventLogAppendCache,
): CodevalancheAgentImmutableRunSnapshot {
  const opened = requireIndex(cache)
  const counts = new Map<string, number>()
  for (const [runId, entry] of opened.runs) counts.set(runId, entry.lineNumbers.length)
  const scopes = [...opened.summaries.values()].map(summary => ({ runId: summary.runId, started: summary.startedAt !== null,
    workspaceId: summary.workspaceId, conversationId: summary.conversationId }))
  const read = new Map<string, { events: CodevalancheAgentEvent[]; lines: number[] }>()
  const run = (runId: string) => {
    const known = read.get(runId)
    if (known) return known
    const count = counts.get(runId) ?? 0
    const index = requireIndex(cache)
    // A replaced log is another journal: nothing of this snapshot may be read from it.
    if (index.logId !== opened.logId) throw new Error("codevalanche_agent_event_log_snapshot_retired")
    const events = count === 0 ? [] : readCodevalancheAgentDurableEventLogResidentRunEvents({ cache: cache.resident, index, runId }).slice(0, count)
    const lines = count === 0 ? [] : (index.runs.get(runId)?.lineNumbers ?? []).slice(0, events.length)
    const value = { events, lines }
    read.set(runId, value)
    return value
  }
  return {
    list: runId => run(runId).events.slice(),
    ordered: runIds => {
      const rows: { line: number; event: CodevalancheAgentEvent }[] = []
      for (const runId of new Set(runIds)) {
        const { events, lines } = run(runId)
        events.forEach((event, position) => rows.push({ line: lines[position] ?? Number.MAX_SAFE_INTEGER, event }))
      }
      return rows.sort((a, b) => a.line - b.line).map(row => row.event)
    },
    conversationRunIds: (workspaceId, conversationId) => scopes
      .filter(scope => scope.started && scope.workspaceId === workspaceId && scope.conversationId === conversationId)
      .map(scope => scope.runId),
  }
}

const WHOLE_JOURNAL_HOLD_MS = 10_000

function holdWholeJournal(cache: CodevalancheAgentDurableEventLogAppendCache, events: CodevalancheAgentEvent[]): void {
  const until = Date.now() + WHOLE_JOURNAL_HOLD_MS
  const hold = cache.wholeJournalHold
  if (hold && hold.events === events) { hold.until = until; return }
  if (hold?.timer) clearTimeout(hold.timer)
  const next: NonNullable<CodevalancheAgentDurableEventLogAppendCache["wholeJournalHold"]> = { events, until, timer: null }
  const release = () => {
    if (cache.wholeJournalHold !== next) return
    const left = next.until - Date.now()
    if (left > 0) { next.timer = setTimeout(release, left); next.timer.unref?.(); return }
    cache.wholeJournalHold = null
  }
  next.timer = setTimeout(release, WHOLE_JOURNAL_HOLD_MS)
  next.timer.unref?.()
  cache.wholeJournalHold = next
}

function dropWholeJournal(cache: CodevalancheAgentDurableEventLogAppendCache): void {
  if (cache.wholeJournalHold?.timer) clearTimeout(cache.wholeJournalHold.timer)
  cache.wholeJournal = null
  cache.wholeJournalVersion = null
  cache.wholeJournalHold = null
}

/** Appends committed events to the whole-journal array taken at `versionBefore`; otherwise drops it. */
function extendWholeJournal(
  cache: CodevalancheAgentDurableEventLogAppendCache,
  versionBefore: string | null,
  versionAfter: string | null,
  appended: readonly CodevalancheAgentEvent[],
): void {
  const memoized = cache.wholeJournal?.deref()
  if (!memoized || versionBefore === null || cache.wholeJournalVersion !== versionBefore) return dropWholeJournal(cache)
  // Never handed out (readers get a copy of the container), so extending it in place is safe.
  for (const event of appended) memoized.push(freezeCodevalancheAgentDurableEventValue(event))
  cache.wholeJournalVersion = versionAfter
}

export function readCodevalancheAgentDurableEventLogCachedEventsSince(
  cache: CodevalancheAgentDurableEventLogAppendCache,
  runId: string,
  afterSeq: number,
): CodevalancheAgentEvent[] {
  const index = requireIndex(cache)
  const resident = cache.resident.entries.get(runId)
  if (resident) {
    cache.resident.counters.hits += 1
    return structuredClone(resident.events.filter((event) => event.seq > afterSeq))
  }
  // Not resident: read only the tail the caller asked for. A long-lived run's
  // backlog is the point of the cursor, and materialising the whole run to
  // throw most of it away would defeat it.
  cache.resident.counters.misses += 1
  return readCodevalancheAgentDurableEventLogIndexedEvents({ index, runId, afterSeq }).events
}

export function invalidateCodevalancheAgentDurableEventLogAppendCache(
  cache: CodevalancheAgentDurableEventLogAppendCache,
): void {
  cache.hydrated = false
  cache.committedVersion = null
  cache.index = null
  cache.invalidated = true
  dropWholeJournal(cache)
  clearCodevalancheAgentDurableEventLogResidentCache(cache.resident)
  cache.validation.clear()
}

/**
 * Marks a run as in use, so the byte budget may not drop it.
 *
 * A run being appended to is by definition active. Eviction is a memory
 * decision and must never become a correctness one, so the budget is allowed
 * to be exceeded rather than to drop a run that is mid-flight.
 */
export function pinCodevalancheAgentDurableEventLogCacheRun(
  cache: CodevalancheAgentDurableEventLogAppendCache,
  runId: string,
): void {
  pinCodevalancheAgentDurableEventLogResidentRun(cache.resident, runId)
}

export function unpinCodevalancheAgentDurableEventLogCacheRun(
  cache: CodevalancheAgentDurableEventLogAppendCache,
  runId: string,
): void {
  unpinCodevalancheAgentDurableEventLogResidentRun(cache.resident, runId)
}

export function readCodevalancheAgentDurableEventLogCacheMetrics(
  cache: CodevalancheAgentDurableEventLogAppendCache,
): {
  hydrated: boolean
  indexedEventCount: number
  indexBytes: number
  residentBytes: number
  residentRuns: number
  maxResidentBytes: number
  reconciliations: number
  totalReconciliationMs: number
  lastReconciliation: CodevalancheAgentDurableEventLogReconciliation | null
  /** Runs whose append-gate fold is held. */
  validationRuns: number
  /** Full validations the append gate paid for (one per run per cache generation). */
  validationFolds: number
  /** Another writer's appends verified from the frontier, without a whole walk. */
  tailExtensions: number
} & CodevalancheAgentDurableEventLogResidentCache["counters"] {
  return {
    hydrated: cache.hydrated,
    indexedEventCount: cache.index?.totalEventCount ?? 0,
    indexBytes: cache.index?.approximateBytes ?? 0,
    residentBytes: cache.resident.residentBytes,
    residentRuns: cache.resident.entries.size,
    maxResidentBytes: cache.resident.maxBytes,
    reconciliations: cache.reconciliations,
    totalReconciliationMs: cache.totalReconciliationMs,
    lastReconciliation: cache.lastReconciliation,
    validationRuns: cache.validation.size,
    validationFolds: cache.validationFolds,
    tailExtensions: cache.tailExtensions,
    ...cache.resident.counters,
  }
}

function requireIndex(
  cache: CodevalancheAgentDurableEventLogAppendCache,
): CodevalancheAgentDurableEventLogIndex {
  if (!cache.index) throw new Error("codevalanche_agent_event_log_append_cache_not_indexed")
  return cache.index
}
