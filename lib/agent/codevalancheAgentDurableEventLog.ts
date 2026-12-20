import fs from "node:fs"
import { isCodevalancheProjectsControlEvent, maskCodevalancheProjectsControlEvent, PROJECT_CONTROL_STREAM_PREFIX } from "../projects/codevalancheProjectsControlValidation.ts"
import { assertCodevalancheDurableWriterAllowsSyncAppend } from "./codevalancheAgentDurableWriterClient.ts"
export { openCodevalancheAgentDurableWriter } from "./codevalancheAgentDurableWriterClient.ts"
export { claimCodevalancheAgentRunWorkerLeaseAwaitable } from "./codevalancheAgentRunWorkerLeaseAwaitable.ts"
import path from "node:path"

import type {
  CodevalancheAgentEvent,
} from "./codevalancheAgentPlatformKernel.ts"
import {
  bindCodevalancheAgentImmutableRunSnapshot,
  isCodevalancheAgentStreamedOutputEventKind,
  readCodevalancheAgentEventsForProjection,
  type CodevalancheAgentEventStore,
} from "./codevalancheAgentEventStore.ts"
import { parseCodevalancheAgentEventLine } from "./codevalancheAgentDurableEventLogFileUtils.ts"
import { scanCodevalancheAgentDurableEventLogJsonl } from "./codevalancheAgentDurableEventLogScan.ts"
import {
  readCodevalancheAgentDurableEventAuditEntriesFromFile,
  readCodevalancheAgentDurableEventLogAuditSecret,
} from "./codevalancheAgentDurableEventLogAudit.ts"
import {
  createCodevalancheJournalSecretMasker,
  observeCodevalancheAgentJournalMasking,
  type CodevalancheJournalSecretMasker,
} from "./codevalancheAgentJournalSecretMask.ts"
import { resolveCodevalancheAgentDurableEventLogAnchorPath } from "./codevalancheAgentDurableEventLogAnchor.ts"
import { appendCodevalancheAgentDurableEventSteps, type CodevalancheAgentDurableEventLogAppender } from "./codevalancheAgentDurableEventLogAppend.ts"
import { openCodevalancheAgentDurableEventLogStreamedAppends } from "./codevalancheAgentDurableEventLogStreamedAppend.ts"
import { runCodevalancheDurableStepsSync } from "./codevalancheAgentDurableSteps.ts"
import {
  adoptCodevalancheAgentDurableEventLogIndex,
  createCodevalancheAgentDurableEventLogAppendCache,
  hydrateCodevalancheAgentDurableEventLogAppendCache,
  invalidateCodevalancheAgentDurableEventLogAppendCache,
  readCodevalancheAgentDurableEventLogCacheMetrics,
  readCodevalancheAgentDurableEventLogCachedEvents,
  readCodevalancheAgentDurableEventLogCachedEventsSince,
  readCodevalancheAgentDurableEventLogCommittedVersion,
  readCodevalancheAgentDurableEventLogFrozenEvents,
  openCodevalancheAgentDurableEventLogRunSnapshot,
} from "./codevalancheAgentDurableEventLogCache.ts"
import {
  readCodevalancheAgentDurableEventLogIndexedEvents,
  verifyCodevalancheAgentDurableEventLogAuditStreaming,
} from "./codevalancheAgentDurableEventLogIndex.ts"
import type {
  CodevalancheAgentProjectionSource,
  CodevalancheAgentProjectionSourceProvider,
} from "./codevalancheAgentDurableEventLogProjections.ts"
import {
  assertCodevalancheAgentEventLogVerificationAllowsMutation,
} from "./codevalancheAgentDurableEventLogVerification.ts"
import {
  replaceCodevalancheAgentDurableEventLogAtPaths,
  type CodevalancheAgentDurableEventLogReplacementResult,
} from "./codevalancheAgentDurableEventLogLifecycle.ts"
import {
  initializeCodevalancheAgentDurableEventLogAtPaths,
  initializeCodevalancheAgentDurableEventLogAtPathsWithVerification,
  readCodevalancheAgentDurableEventLogManifestAtPaths,
} from "./codevalancheAgentDurableEventLogInitialization.ts"
import {
  createCodevalancheRunLeaseOwnerId,
  createCodevalancheRunLeaseTakeoverGrant,
  readCodevalancheRunLease,
  withCodevalancheFileLock,
  type CodevalancheRunLeaseGrant,
} from "./codevalancheAgentRunLease.ts"
import { resolveCodevalancheFileLockTimeoutMsForFiles } from "./codevalancheFileLock.ts"
import { offerCodevalancheAgentDurableEventLogVerifiedIndex, readCodevalancheAgentDurableEventLogVerifiedIndex } from "./codevalancheAgentDurableEventLogVerifiedIndexSource.ts"
import { createCodevalancheAgentRetiredRunsReader, retireCodevalancheAgentRunsAtPaths } from "./codevalancheAgentDurableEventLogRetiredRuns.ts"
import { prepareCodevalancheAgentDurableEventLogSealedIndex } from "./codevalancheAgentDurableEventLogSealedIndex.ts"
import {
  planCodevalancheTransportBacklogPage,
  type CodevalancheTransportGap,
} from "../codevalanche/transport/index.ts"

export { isCodevalancheAgentEventLogVerificationVerifiedClean } from "./codevalancheAgentDurableEventLogVerification.ts"

export type CodevalancheAgentDurableEventLogManifest = {
  schemaVersion: 1 | 2
  storageEngine: "jsonl"
  createdAt: string
  audit?: CodevalancheAgentDurableEventLogAuditManifest
}

export type CodevalancheAgentDurableEventLogAuditManifest = {
  mode: "local_hmac_sha256"
  algorithm: "hmac-sha256"
  keyId: string
  logId: string
  createdAt: string
  keyStorage?: "local_file" | "external_file"
  keyPath?: string
}

export type CodevalancheAgentDurableEventAuditEntry = {
  v: 1
  line: number
  runId: string
  seq: number
  algorithm: "hmac-sha256"
  keyId: string
  eventHash: string
  previousMac: string | null
  mac: string
}

export type CodevalancheAgentDurableEventLogHead = {
  v: 1
  logId: string
  algorithm: "hmac-sha256"
  keyId: string
  eventCount: number
  lastMac: string | null
  eventsBytes: number
  auditBytes: number
  mac: string
}

export type CodevalancheAgentDurableEventAuditVerification = {
  mode: "local_hmac_sha256" | "legacy_unsigned"
  ok: boolean
  verified: boolean
  eventCount: number
  signedEventCount: number
  lastMac: string | null
  reason: string | null
  state: CodevalancheAgentEventLogVerification["state"]
  totalCount: number
  firstInvalidLine?: number
}

export type CodevalancheAgentEventLogVerification = {
  mode: "local_hmac_sha256" | "legacy_unsigned"
  verified: boolean
  state: "clean" | "legacy-unsigned" | "unsigned-tail" | "chain-mismatch" | "missing-audit" | "missing-events" | "missing-head" | "missing-anchor" | "head-mismatch" | "anchor-mismatch" | "rollback-detected"
  verifiedCount: number
  totalCount: number
  firstInvalidLine?: number
  reason?: string | null
}

export type CodevalancheAgentDurableEventLogSnapshot = {
  events: CodevalancheAgentEvent[]
  verification: CodevalancheAgentEventLogVerification
  /** Captured only with a verified chain under the existing append lock. */
  commit?: { logId: string; headMac: string; eventCount: number }
}

/**
 * The snapshot's verdict and commit head, without its events.
 *
 * `runIds` is present only when the answer came with an index -- the
 * checkpoint's, or a walk that built one. It is the set of runs the verified
 * journal contains, which is the one whole-journal question that can be
 * answered from positions alone.
 */
export type CodevalancheAgentDurableEventLogVerifiedHead = {
  verification: CodevalancheAgentEventLogVerification
  commit?: { logId: string; headMac: string; eventCount: number }
  /** Which read answered: the checkpoint, the writer's resident verified index, or a fresh walk. */
  source: "checkpoint" | "resident" | "scan"
  runIds?: readonly string[]
}

export type CodevalancheAgentDurableEventLogPaths = {
  rootDir: string
  manifestPath: string
  eventsPath: string
  auditPath: string
  headPath: string
  anchorPath: string
  transactionPath: string
  auditKeyPath: string
}

export function resolveCodevalancheAgentDurableEventLogPaths(rootDir: string): CodevalancheAgentDurableEventLogPaths {
  const resolvedRoot = path.resolve(rootDir)
  return {
    rootDir: resolvedRoot,
    manifestPath: path.join(resolvedRoot, "manifest.json"),
    eventsPath: path.join(resolvedRoot, "events.jsonl"),
    auditPath: path.join(resolvedRoot, "events.audit.jsonl"),
    headPath: path.join(resolvedRoot, "events.head.json"),
    anchorPath: resolveCodevalancheAgentDurableEventLogAnchorPath(resolvedRoot),
    transactionPath: path.join(resolvedRoot, "events.transaction.json"),
    auditKeyPath: path.join(resolvedRoot, "events.audit.key"),
  }
}

export function initializeCodevalancheAgentDurableEventLog(input: {
  rootDir: string
  createdAt: string
  auditKeyPath?: string
}): CodevalancheAgentDurableEventLogManifest {
  const paths = resolveCodevalancheAgentDurableEventLogPaths(input.rootDir)
  return initializeCodevalancheAgentDurableEventLogAtPaths(paths, input)
}

export function readCodevalancheAgentDurableEventLogManifest(rootDir: string): CodevalancheAgentDurableEventLogManifest {
  const paths = resolveCodevalancheAgentDurableEventLogPaths(rootDir)
  return readCodevalancheAgentDurableEventLogManifestAtPaths(paths)
}

/**
 * #83: retire runs whose own log can no longer take an event, without touching
 * the journal (`codevalancheAgentDurableEventLogRetiredRuns.ts`).
 */
export function retireCodevalancheAgentDurableEventLogRuns(input: {
  rootDir: string
  entries: readonly { readonly runId: string; readonly lastSeq: number; readonly lastTs: string }[]
  now?: () => string
}): { added: number } {
  const paths = resolveCodevalancheAgentDurableEventLogPaths(input.rootDir)
  return retireCodevalancheAgentRunsAtPaths({
    paths,
    manifest: readCodevalancheAgentDurableEventLogManifestAtPaths(paths),
    entries: input.entries,
    ...(input.now ? { now: input.now } : {}),
  })
}

export function replaceCodevalancheAgentDurableEventLog(input: {
  rootDir: string
  expectedLogId: string
  confirmNoLiveWriters: true
}): CodevalancheAgentDurableEventLogReplacementResult {
  return replaceCodevalancheAgentDurableEventLogAtPaths({
    paths: resolveCodevalancheAgentDurableEventLogPaths(input.rootDir),
    expectedLogId: input.expectedLogId,
    confirmNoLiveWriters: input.confirmNoLiveWriters,
  })
}

/**
 * The jsonl store, with the two members that are NOT part of the generic store
 * contract: the projection source and the cache's own counters.
 *
 * They are declared here, together, because a store that WRAPS this one has to
 * forward them deliberately. `listImmutable` is the precedent: a wrapper that
 * dropped it left the optimisation unreachable in every shipped build while the
 * tests that injected the raw store stayed green.
 */
export type CodevalancheAgentDurableEventStore = CodevalancheAgentEventStore
  & CodevalancheAgentProjectionSourceProvider
  & {
    readCodevalancheAgentDurableEventLogCacheMetrics?: () =>
      ReturnType<typeof readCodevalancheAgentDurableEventLogCacheMetrics>
    /** Resolves once every chunk queued through `appendStreamed` is durable (or has failed). */
    settleStreamedAppends?: () => Promise<void>
    /** #124: resolves once the projection source's index is in memory, read off the request path. Never rejects. */
    whenCodevalancheAgentProjectionSourceReady?: () => Promise<void>
  }

export type CodevalancheAgentDurableEventStoreRuntime = {
  store: CodevalancheAgentDurableEventStore
  initialization: { source: "scan" | "checkpoint" | "new-or-legacy"; durationMs: number }
  /**
   * The chain walk that opening the store already performed, or `null` when
   * opening performed none (a log created by this call, or a legacy unsigned
   * one). A caller that needs the log's state reads it from here; asking the
   * log again would re-walk the whole HMAC chain on bytes that have not moved.
   */
  verification: CodevalancheAgentEventLogVerification | null
}

export function createJsonlCodevalancheAgentEventStore(input: {
  rootDir: string
  createdAt: string
  auditKeyPath?: string
  leaseOwnerId?: string
  leaseTtlMs?: number
  leaseNow?: () => string
  /** How long a streamed append waits off the loop for another holder's append lock. Default: the size-scaled wait's ceiling. */
  streamedAppendLockPatienceMs?: number
}): CodevalancheAgentDurableEventStore {
  return createJsonlCodevalancheAgentEventStoreRuntime(input).store
}

export function createJsonlCodevalancheAgentEventStoreRuntime(input: {
  rootDir: string
  createdAt: string
  auditKeyPath?: string
  leaseOwnerId?: string
  leaseTtlMs?: number
  leaseNow?: () => string
  /** The process's writer store only: whole-journal readers may answer from its verified index. */
  offerVerifiedIndexToReaders?: boolean
  streamedAppendLockPatienceMs?: number
}): CodevalancheAgentDurableEventStoreRuntime {
  const paths = resolveCodevalancheAgentDurableEventLogPaths(input.rootDir)
  const initialization = initializeCodevalancheAgentDurableEventLogAtPathsWithVerification(paths, input)
  const manifest = initialization.manifest
  const leaseOwnerId = input.leaseOwnerId || createCodevalancheRunLeaseOwnerId()
  const appendCache = createCodevalancheAgentDurableEventLogAppendCache()
  // Opening supplied the verified index, from a walk or its authenticated,
  // unchanged-artifact checkpoint. Adopt it rather than walking again. The
  // cache still carries the version captured under the opening lock, so a
  // writer that lands after this store opened is still seen, re-read and
  // re-verified by the first list()/append that notices the change.
  if (initialization.verification && initialization.verifiedRead) {
    try {
      adoptCodevalancheAgentDurableEventLogIndex(
        appendCache,
        initialization.verifiedRead.index,
        initialization.verification.eventCount,
      )
    } catch {
      // Nothing here may weaken the open: the walk already refused an unclean
      // log. An indexing failure only costs the shortcut, so fall back to the
      // ordinary lazy hydration on the first read.
      invalidateCodevalancheAgentDurableEventLogAppendCache(appendCache)
    }
  }
  if (input.offerVerifiedIndexToReaders && manifest.audit) offerCodevalancheAgentDurableEventLogVerifiedIndex(paths, appendCache)

  const appender: CodevalancheAgentDurableEventLogAppender = {
    paths, cache: appendCache, leaseOwnerId, leaseTtlMs: input.leaseTtlMs, leaseNow: input.leaseNow,
  }
  // #83: the runs retired next to this journal, travelling with the projection source.
  const readRetiredRuns = createCodevalancheAgentRetiredRunsReader({ paths, manifest })
  const streamed = openCodevalancheAgentDurableEventLogStreamedAppends({ appender, lockPatienceMs: input.streamedAppendLockPatienceMs })
  // #142: clear secrets are masked AT SAVE, keyed by this journal's audit key;
  // the desktop's live streams still show the original (see the masker).
  let masker: CodevalancheJournalSecretMasker | null = null
  const maskForJournal = (event: CodevalancheAgentEvent): CodevalancheAgentEvent => {
    if (!masker) {
      let keyMaterial: string | null = null
      try {
        keyMaterial = manifest.audit ? readCodevalancheAgentDurableEventLogAuditSecret(paths, manifest, manifest.audit.keyId) : null
      } catch {
        // A missing key fails the append itself, with its own reason; the tag falls back to an unkeyed hash.
      }
      masker = createCodevalancheJournalSecretMasker(keyMaterial)
    }
    const persisted = masker.maskEvent(maskCodevalancheProjectsControlEvent(event, masker.maskText))
    if (!isCodevalancheProjectsControlEvent(event)) observeCodevalancheAgentJournalMasking(event, persisted)
    return persisted
  }

  const store: CodevalancheAgentDurableEventStore = {
    prepareProjectControlLeaseTakeover(streamId) {
      if (!streamId.startsWith(PROJECT_CONTROL_STREAM_PREFIX)
        || store.list(streamId)[0]?.kind !== "project.created") throw new Error("project_control_takeover_requires_existing_stream")
      const previousLease = readCodevalancheRunLease(paths.rootDir, streamId)
      if (!previousLease) throw new Error("project_control_takeover_requires_existing_lease")
      const now = input.leaseNow?.() ?? new Date().toISOString()
      if (previousLease.ownerId === leaseOwnerId) throw new Error("project_control_takeover_requires_different_owner")
      if (Date.parse(previousLease.expiresAt) > Date.parse(now)) throw new Error(`run_lease_held:${previousLease.ownerId}:expires=${previousLease.expiresAt}`)
      return createCodevalancheRunLeaseTakeoverGrant({ previousLease, ownerId: leaseOwnerId, now, ttlMs: input.leaseTtlMs })
    },
    append(original) {
      assertCodevalancheDurableWriterAllowsSyncAppend(paths.rootDir)
      const event = maskForJournal(original)
      if (appendCache.poisoned) throw appendCache.poisoned
      if (!manifest.audit) assertCodevalancheAgentDurableEventLogVerifiedForMutation(paths)
      // Every output chunk this store queued is written first, in call order.
      streamed.drain()
      streamed.throwFailure(event.runId)
      runCodevalancheDurableStepsSync(appendCodevalancheAgentDurableEventSteps(appender, event))
    },
    /** An output event, its lock wait and fsyncs off the event loop (codevalancheAgentDurableEventLogStreamedAppend.ts). */
    appendStreamed(original) {
      assertCodevalancheDurableWriterAllowsSyncAppend(paths.rootDir)
      const event = maskForJournal(original)
      if (appendCache.poisoned) throw appendCache.poisoned
      const output = isCodevalancheAgentStreamedOutputEventKind(event.kind)
      if (!manifest.audit || !output || !streamed.enqueue(event)) store.append(event)
    },
    /** The run as its writer must number it: committed events, then its own chunks still in flight. */
    listForWriter(runId: string) {
      const committed = store.listImmutable!(runId)
      const pending = streamed.pendingEvents(runId)
      return pending.length === 0 ? committed : [...committed, ...pending]
    },
    settleStreamedAppends: () => streamed.idle(),
    // N24: a position in the FIFO, not an empty queue -- other runs' later chunks do not hold it.
    settleQueuedStreamedAppends: () => streamed.settle(),
    queuedStreamedAppendCount: () => streamed.queuedCount(),
    listImmutable(runId?: string) {
      if (!manifest.audit) return readCodevalancheAgentDurableEventLogSnapshot(paths.rootDir, runId).events
      if (appendCache.poisoned) throw appendCache.poisoned
      if (!isCommittedCacheCurrent()) {
        withCodevalancheAgentDurableEventLogReadLock(paths, () => hydrateCodevalancheAgentDurableEventLogAppendCache(paths, appendCache))
      }
      // Hydration froze every record, so the only copy either read needs is the
      // container. `list()` still deep-clones — that is its contract — but the
      // whole-journal read is the one that pays for it on a real journal.
      return readCodevalancheAgentDurableEventLogFrozenEvents(appendCache, runId)
    },
    readImmutableRunSnapshot() {
      if (!manifest.audit) return null
      if (appendCache.poisoned) throw appendCache.poisoned
      if (!isCommittedCacheCurrent()) {
        withCodevalancheAgentDurableEventLogReadLock(paths, () => hydrateCodevalancheAgentDurableEventLogAppendCache(paths, appendCache))
      }
      return appendCache.index ? openCodevalancheAgentDurableEventLogRunSnapshot(appendCache) : null
    },
    list(runId) {
      if (!manifest.audit) return readCodevalancheAgentDurableEventLogSnapshot(paths.rootDir, runId).events
      if (appendCache.poisoned) throw appendCache.poisoned
      if (!isCommittedCacheCurrent()) {
        withCodevalancheAgentDurableEventLogReadLock(paths, () => hydrateCodevalancheAgentDurableEventLogAppendCache(paths, appendCache))
      }
      return readCodevalancheAgentDurableEventLogCachedEvents(appendCache, runId)
    },
    /**
     * The projection service's way in: positions instead of history.
     *
     * A caller that only projects takes this and reads the runs it actually
     * cares about. It is null for a legacy unsigned journal, and null while the
     * index cannot be refreshed, so the service falls back to the store's own
     * read rather than answering from something unverified.
     */
    readCodevalancheAgentProjectionSource(): CodevalancheAgentProjectionSource | null {
      if (!manifest.audit) return null
      if (appendCache.poisoned) throw appendCache.poisoned
      if (!isCommittedCacheCurrent()) {
        // The reconciliation path. It is counted and described on the cache
        // (`reconciliations`, `lastReconciliation`) so a caller can report that
        // this beat paid for a verified rebuild -- 5C.3's requirement is that
        // the path be marked and costed, not that it stop existing.
        withCodevalancheAgentDurableEventLogReadLock(paths, () =>
          hydrateCodevalancheAgentDurableEventLogAppendCache(
            paths,
            appendCache,
            appendCache.invalidated ? "invalidated" : appendCache.index ? "version-changed" : "absent",
          ))
      }
      if (!appendCache.index) return null
      const retired = readRetiredRuns()
      return { kind: "indexed", index: appendCache.index, cache: appendCache, ...(retired ? { retired } : {}) }
    },
    readCodevalancheAgentDurableEventLogCacheMetrics() {
      return readCodevalancheAgentDurableEventLogCacheMetrics(appendCache)
    },
    // #124: the restored index's sealed segments, read with fs.promises in short
    // slices instead of synchronously inside the first projection that touches it.
    whenCodevalancheAgentProjectionSourceReady() {
      const index = manifest.audit && !appendCache.poisoned ? appendCache.index : null
      return index ? prepareCodevalancheAgentDurableEventLogSealedIndex(index) : Promise.resolve()
    },
    listSince(runId: string, afterSeq: number, limit?: number) {
      const tail = readTailSince(runId, afterSeq)
      // Unbounded by default so every existing caller keeps the contract it was
      // written against; bounded the moment a caller states a page size. The
      // transport path always states one — see `readCodevalancheAgentDurableEventPage`.
      if (limit === undefined) return tail
      return tail.slice(0, Math.max(0, limit))
    },
  }

  store.readImmutableRunSnapshot = bindCodevalancheAgentImmutableRunSnapshot(store.readImmutableRunSnapshot!, store.listImmutable)
  return {
    store,
    initialization: { source: initialization.readSource ?? "new-or-legacy", durationMs: initialization.durationMs ?? 0 },
    verification: initialization.verification
      ? toCodevalancheAgentEventLogVerification(initialization.verification)
      : null,
  }

  // While a streamed append of this store is suspended between its fsyncs it
  // holds the append lock, so no writer can move the journal: the cache, made
  // coherent under that lock, IS the committed state (the chunk in flight is
  // not committed yet, and no reader sees it).
  function isCommittedCacheCurrent(): boolean {
    if (!appendCache.hydrated) return false
    return streamed.holdsAppendLock() || readCodevalancheAgentDurableEventLogCommittedVersion(paths) === appendCache.committedVersion
  }

  function readTailSince(runId: string, afterSeq: number): CodevalancheAgentEvent[] {
    if (!manifest.audit) {
      return readCodevalancheAgentDurableEventLogSnapshot(paths.rootDir, runId).events.filter((event) => event.seq > afterSeq)
    }
    if (appendCache.poisoned) throw appendCache.poisoned
    if (!isCommittedCacheCurrent()) {
      withCodevalancheAgentDurableEventLogReadLock(paths, () => hydrateCodevalancheAgentDurableEventLogAppendCache(paths, appendCache))
    }
    return readCodevalancheAgentDurableEventLogCachedEventsSince(appendCache, runId, afterSeq)
  }
}

export type CodevalancheAgentDurableEventPage =
  | {
      /** The whole requested backlog fitted in one page. */
      complete: true
      events: CodevalancheAgentEvent[]
      head: number
    }
  | {
      /**
       * The backlog exceeded the page. The events are the FIRST page and the
       * gap names exactly what is not in it, so the caller re-snapshots instead
       * of mistaking a truncated page for a complete tail.
       */
      complete: false
      events: CodevalancheAgentEvent[]
      head: number
      gap: CodevalancheTransportGap
    }

/**
 * Bounded read for the transport plane.
 *
 * `listSince` answers "everything after N" and, on a long-lived run, that is a
 * whole-tail read with no ceiling: the caller allocates it, serialises it and
 * pushes it at a client in one go. This is the bounded form. Over-page is not
 * silently truncated — silent truncation is exactly the defect the client-side
 * fence exists to catch — it is reported as the typed `snapshot_required` gap.
 */
export function readCodevalancheAgentDurableEventPage(input: {
  store: CodevalancheAgentEventStore
  runId: string
  afterSeq: number
  pageSize: number
}): CodevalancheAgentDurableEventPage {
  const tail = input.store.listSince
    ? input.store.listSince(input.runId, input.afterSeq)
    : readCodevalancheAgentEventsForProjection(input.store, input.runId).filter((event) => event.seq > input.afterSeq)
  const head = tail.length > 0 ? tail[tail.length - 1].seq : input.afterSeq
  const plan = planCodevalancheTransportBacklogPage({
    afterRevision: Math.max(0, input.afterSeq),
    head: Math.max(0, head),
    pageSize: input.pageSize,
  })
  if (plan.fits) return { complete: true, events: tail, head }
  return {
    complete: false,
    events: tail.slice(0, input.pageSize),
    head,
    gap: plan.gap,
  }
}

export function recordCodevalancheAgentDurableRunLeaseTakeover(input: {
  rootDir: string
  runId: string
  ownerId: string
  now: () => string
  ttlMs?: number
}): CodevalancheRunLeaseGrant {
  const snapshot = readCodevalancheAgentDurableEvents(input.rootDir, input.runId)
  const events = snapshot.events
  if (events.length === 0) throw new Error(`run_lease_takeover_requires_existing_run:${input.runId}`)
  assertCodevalancheAgentEventLogVerificationAllowsMutation(snapshot.verification)
  const now = input.now()
  const existingLease = readCodevalancheRunLease(input.rootDir, input.runId)
  if (!existingLease) throw new Error(`run_lease_takeover_requires_existing_lease:${input.runId}`)
  if (Date.parse(existingLease.expiresAt) > Date.parse(now)) {
    throw new Error(`run_lease_held:${existingLease.ownerId}:expires=${existingLease.expiresAt}`)
  }
  const grant = createCodevalancheRunLeaseTakeoverGrant({
    previousLease: existingLease,
    ownerId: input.ownerId,
    now,
    ttlMs: input.ttlMs,
  })
  const store = createJsonlCodevalancheAgentEventStore({
    rootDir: input.rootDir,
    createdAt: now,
    leaseOwnerId: input.ownerId,
    leaseTtlMs: input.ttlMs,
    leaseNow: () => now,
  })
  store.append({
    v: 1,
    runId: input.runId,
    seq: events.length + 1,
    ts: now,
    kind: "lease.takeover",
    payloadV: 1,
    payload: grant,
  })
  return grant
}

export function readCodevalancheAgentDurableEvents(rootDir: string, runId?: string): CodevalancheAgentDurableEventLogSnapshot {
  return readCodevalancheAgentDurableEventLogSnapshot(rootDir, runId)
}

export function readCodevalancheAgentDurableEventLogSnapshot(
  rootDir: string,
  runId?: string,
): CodevalancheAgentDurableEventLogSnapshot {
  const paths = resolveCodevalancheAgentDurableEventLogPaths(rootDir)
  return withCodevalancheAgentDurableEventLogReadLock(paths, () => {
    const manifest = fs.existsSync(/*turbopackIgnore: true*/ paths.manifestPath)
      ? readCodevalancheAgentDurableEventLogManifest(paths.rootDir)
      : null
    // WHERE THE VERDICT COMES FROM, and what is still true of it.
    //
    // The contract has not moved: this function answers with a VERIFIED
    // snapshot, and the verdict it returns is always a verdict over the WHOLE
    // journal -- never over the segment it was about to display. What changed
    // is which whole-journal verification is allowed to supply it. The journal
    // keeps a MAC-authenticated verdict beside itself in
    // `events.index-checkpoint.json`, written only from a walk that had just
    // verified the chain end to end, and
    // `readCodevalancheAgentDurableEventLogCheckpoint` hands it back only when
    // the HMAC over the verdict AND the positions verifies under the journal's
    // own audit key, the manifest is byte-identical, the events path and logId
    // match, and the committed-version fingerprint still describes the
    // artifacts. Absent, stale, oversized, externally keyed or failing
    // authentication is a MISS -- never a verdict -- and a miss walks the chain
    // below exactly as this function always did. Asked first, under the same
    // gate: the writer store's resident verified index (VerifiedIndexSource).
    //
    // This is the same trust model, the same helper and the same freshness gate
    // that `readCodevalancheAgentDurableEventLogVerifiedHead` and
    // `readCodevalancheAgentDurableEventLogVerifiedRuns` already answer from,
    // and the same one the open path accepts for the store's whole lifetime;
    // the trade-off it rests on is argued at length on the head reader below
    // and in `codevalancheAgentDurableEventLogCacheVersion.ts`. Reading a run's
    // events from this checkpoint is therefore not a new level of trust, it is
    // the level this process already runs at -- while re-walking 1.3 GiB to
    // read one run's events was a second full verification layered on a store
    // that had already stopped taking one.
    //
    // THE `runId === undefined` CASE TAKES THE FAST PATH TOO, deliberately,
    // and it is the WEAKER of the two wins. Its read-back is unchanged -- every
    // event is still materialised through the same indexed read the walk's own
    // branch uses below -- so all that disappears is the second pass over
    // `events.audit.jsonl` and the per-line MAC. Measured on a 218 MB synthetic
    // signed journal (9,200 events, 400 runs, 2026-09-21): 612 ms -> 221 ms
    // median, against 398 ms -> 7 ms for the per-run read this change exists
    // for. The resident peak does NOT improve and moves slightly the wrong way
    // -- 770 MB -> 830 MB peak RSS -- because the checkpoint's deserialised
    // positions stay resident beside the events they located. A caller that
    // wants the whole journal without that peak is not served by this function
    // at all and already has `readCodevalancheAgentDurableEventLogVerifiedRuns`,
    // which hands the runs over one at a time from these same positions.
    const checkpoint = manifest?.audit ? readCodevalancheAgentDurableEventLogVerifiedIndex(paths, manifest) : null
    if (checkpoint) {
      const verification = toCodevalancheAgentEventLogVerification(checkpoint.verification)
      const events = readCodevalancheAgentDurableEventLogIndexedEvents({
        index: checkpoint.index,
        ...(runId === undefined ? {} : { runId }),
      }).events
      return { events, verification, ...readCodevalancheAgentDurableEventLogCommitIfVerified(paths, manifest, verification) }
    }
    const walked = verifyCodevalancheAgentDurableEventLogAuditStreaming({ paths, manifest, buildIndex: true })
    const verification = toCodevalancheAgentEventLogVerification(walked.verification)
    if (!walked.index) {
      // No index means the walk did not reach a clean verdict. A legacy
      // unsigned journal still has to answer with its events, so it is read
      // through the scan rather than through positions nobody recorded.
      const events = readCodevalancheAgentDurableEventLogUnindexedEvents(paths, walked.verification.eventCount, runId)
      return { events, verification }
    }
    const events = readCodevalancheAgentDurableEventLogIndexedEvents({
      index: walked.index,
      ...(runId === undefined ? {} : { runId }),
    }).events
    return { events, verification, ...readCodevalancheAgentDurableEventLogCommitIfVerified(paths, manifest, verification) }
  })
}

/**
 * The `commit` half of a snapshot, in one place so the two readers below cannot
 * drift apart on what "committed" means.
 *
 * The order of the reads is the order the snapshot has always taken them: the
 * head is parsed BEFORE the transaction file is looked for, so a journal whose
 * head is unreadable still throws rather than quietly answering "no commit".
 * The verdict guard in front is what the snapshot's own indexed branch already
 * guaranteed by construction -- an index exists only for a verified, clean,
 * signed journal -- and is what lets the verdict-only reader call this without
 * reading a head that a refused journal may not have.
 */
function readCodevalancheAgentDurableEventLogCommitIfVerified(
  paths: CodevalancheAgentDurableEventLogPaths,
  manifest: CodevalancheAgentDurableEventLogManifest | null,
  verification: CodevalancheAgentEventLogVerification,
): Pick<CodevalancheAgentDurableEventLogSnapshot, "commit"> {
  if (!verification.verified || verification.state !== "clean" || !manifest?.audit) return {}
  const head = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ paths.headPath, "utf8")) as CodevalancheAgentDurableEventLogHead
  if (fs.existsSync(/*turbopackIgnore: true*/ paths.transactionPath)) return {}
  return { commit: { logId: manifest.audit.logId, headMac: head.mac, eventCount: head.eventCount } }
}

/**
 * "Is this journal verified and clean, and what is its commit head?" -- without
 * the journal's events.
 *
 * WHY THIS EXISTS. `readCodevalancheAgentDurableEventLogSnapshot(rootDir)` with
 * no runId answers that question by materialising every event: on the owner's
 * journal (483 MB, 148,066 events) the verified walk costs 1,880 ms and the
 * read-back that follows it costs a further 879 ms and 1.1 GiB of transient
 * heap -- for three fields. Native run admission took that on EVERY run start
 * and used only `verification.verified`, `verification.state` and
 * `commit.logId`. This reader answers the same three fields in 10-12 ms.
 *
 * HOW. The journal already keeps a MAC-authenticated verdict beside itself in
 * `events.index-checkpoint.json`, and the open path
 * (`initializeCodevalancheAgentDurableEventLogAtPathsWithVerification`) already
 * answers from it. `readCodevalancheAgentDurableEventLogCheckpoint` refuses it
 * unless the HMAC over the verdict AND the positions verifies under the
 * journal's own audit key, the manifest is byte-identical, the events path and
 * logId match, and the committed-version fingerprint still describes the
 * artifacts. Anything else is a miss, never a verdict.
 *
 * THE FRESHNESS GATE, STATED PLAINLY. That fingerprint
 * (`readCodevalancheAgentDurableEventLogCommittedVersion`) compares the head
 * and the anchor by CONTENT, but `events.jsonl` and `events.audit.jsonl` by
 * metadata -- `size:mtimeNs:ctimeNs:dev:ino`. So a tamper that rewrote the
 * events file in place at exactly the same size and then restored both mtime
 * and ctime would pass this gate and fail a fresh walk. That is a deliberate,
 * already-load-bearing trade-off, documented at length in
 * `codevalancheAgentDurableEventLogCacheVersion.ts`: every committed generation
 * rewrites the signed head, whose content is in the fingerprint, and ctime is
 * read because a normal write cannot restore it (#146 retired the year-2000
 * mtime seal; the files keep their real times). It is also the trust level
 * this process ALREADY runs at -- the open path accepts the same checkpoint for
 * the store's whole lifetime and every append afterwards trusts the cached
 * index -- so answering admission from it removes a second full verification
 * layered on a store that had already stopped taking one, rather than lowering
 * the bar. On a miss or a stale fingerprint this falls back to the same
 * verified chain walk, which is the same verdict for none of the read-back.
 *
 * A PURE READER. It writes nothing: no checkpoint on a miss. Refreshing the checkpoint
 * stays where it already is -- the open path and the append path at quiescence.
 *
 * Callers that need events keep the snapshot; attestation-minting callers keep
 * the full verified walk on purpose, because an attestation computed from
 * positions a previous walk recorded is a claim about bytes nobody re-read at
 * the moment of signing.
 */
export function readCodevalancheAgentDurableEventLogVerifiedHead(
  rootDir: string,
): CodevalancheAgentDurableEventLogVerifiedHead {
  const paths = resolveCodevalancheAgentDurableEventLogPaths(rootDir)
  return withCodevalancheAgentDurableEventLogReadLock(paths, () => {
    const manifest = fs.existsSync(/*turbopackIgnore: true*/ paths.manifestPath)
      ? readCodevalancheAgentDurableEventLogManifest(paths.rootDir)
      : null
    const checkpoint = manifest?.audit ? readCodevalancheAgentDurableEventLogVerifiedIndex(paths, manifest) : null
    const verification = toCodevalancheAgentEventLogVerification(checkpoint
      ? checkpoint.verification
      : verifyCodevalancheAgentDurableEventLogAuditStreaming({ paths, manifest, buildIndex: false }).verification)
    return {
      verification,
      source: checkpoint?.source ?? "scan",
      ...(checkpoint ? { runIds: Object.freeze([...checkpoint.index.runIds]) } : {}),
      ...readCodevalancheAgentDurableEventLogCommitIfVerified(paths, manifest, verification),
    }
  })
}

/**
 * The same verdict and commit head, plus each run's events handed over ONE RUN
 * AT A TIME.
 *
 * For the whole-journal questions that are not really about the whole journal
 * at once: "does every run in here still validate", "which admission requests
 * have a `run.started`". Both are genuine whole-journal questions -- the
 * absence proof in `readCodevalancheNativeUnpublishedRequests` is not sound
 * without them -- but neither needs all 148,066 events resident at the same
 * time. Reading run by run from the positions the verified walk recorded keeps
 * the peak at the largest single run instead of the journal.
 *
 * The visitor runs INSIDE the append lock, so it must not append, and it must
 * not retain the arrays it is handed.
 *
 * It is called only when there is an index, and an index exists only for a
 * journal that reached a verified, clean verdict. A refused journal therefore
 * visits nothing -- which is correct, because every caller refuses on the
 * verdict before it looks at runs.
 */
export function readCodevalancheAgentDurableEventLogVerifiedRuns(input: {
  rootDir: string
  visitRun: (runId: string, events: CodevalancheAgentEvent[]) => void
}): CodevalancheAgentDurableEventLogVerifiedHead {
  const paths = resolveCodevalancheAgentDurableEventLogPaths(input.rootDir)
  return withCodevalancheAgentDurableEventLogReadLock(paths, () => {
    const manifest = fs.existsSync(/*turbopackIgnore: true*/ paths.manifestPath)
      ? readCodevalancheAgentDurableEventLogManifest(paths.rootDir)
      : null
    const checkpoint = manifest?.audit ? readCodevalancheAgentDurableEventLogVerifiedIndex(paths, manifest) : null
    // A miss has to build the index it is about to read runs through, so this
    // fallback walks with `buildIndex: true` where the verdict-only reader
    // above can walk without one.
    const walked = checkpoint ? null : verifyCodevalancheAgentDurableEventLogAuditStreaming({ paths, manifest, buildIndex: true })
    const index = checkpoint ? checkpoint.index : walked?.index ?? null
    const verification = toCodevalancheAgentEventLogVerification(checkpoint ? checkpoint.verification : walked!.verification)
    const head: CodevalancheAgentDurableEventLogVerifiedHead = {
      verification,
      source: checkpoint?.source ?? "scan",
      ...(index ? { runIds: Object.freeze([...index.runIds]) } : {}),
      ...readCodevalancheAgentDurableEventLogCommitIfVerified(paths, manifest, verification),
    }
    if (index) {
      for (const runId of index.runIds) {
        input.visitRun(runId, readCodevalancheAgentDurableEventLogIndexedEvents({ index, runId }).events)
      }
    }
    return head
  })
}

/**
 * The read for a journal that produced no index: legacy unsigned, or a walk
 * that refused. It still streams -- there is no reason for a journal that
 * failed verification to be the one read into memory whole.
 */
function readCodevalancheAgentDurableEventLogUnindexedEvents(
  paths: CodevalancheAgentDurableEventLogPaths,
  limit: number,
  runId?: string,
): CodevalancheAgentEvent[] {
  const events: CodevalancheAgentEvent[] = []
  scanCodevalancheAgentDurableEventLogJsonl({
    filePath: paths.eventsPath,
    visit: (line) => {
      if (line.lineNumber > limit) return "stop"
      const event = parseCodevalancheAgentEventLine(line.text, line.lineNumber)
      if (!runId || event.runId === runId) events.push(event)
      return undefined
    },
  })
  return events
}

export function readCodevalancheAgentDurableEventAuditEntries(rootDir: string): CodevalancheAgentDurableEventAuditEntry[] {
  const paths = resolveCodevalancheAgentDurableEventLogPaths(rootDir)
  return readCodevalancheAgentDurableEventAuditEntriesFromFile(paths.auditPath)
}

export function verifyCodevalancheAgentDurableEventLogAudit(
  rootDirOrPaths: string | CodevalancheAgentDurableEventLogPaths,
): CodevalancheAgentDurableEventAuditVerification {
  const paths = typeof rootDirOrPaths === "string" ? resolveCodevalancheAgentDurableEventLogPaths(rootDirOrPaths) : rootDirOrPaths
  return withCodevalancheAgentDurableEventLogReadLock(paths, () => verifyCodevalancheAgentDurableEventLogAuditUnlocked(paths))
}

function verifyCodevalancheAgentDurableEventLogAuditUnlocked(
  paths: CodevalancheAgentDurableEventLogPaths,
): CodevalancheAgentDurableEventAuditVerification {
  const manifest = fs.existsSync(/*turbopackIgnore: true*/ paths.manifestPath) ? readCodevalancheAgentDurableEventLogManifest(paths.rootDir) : null
  // Lot G — G2 (REL-01): the streaming walk; the whole-file form no longer exists in the product.
  return verifyCodevalancheAgentDurableEventLogAuditStreaming({ paths, manifest }).verification
}

export function listCodevalancheAgentDurableRunIds(rootDir: string): string[] {
  const paths = resolveCodevalancheAgentDurableEventLogPaths(rootDir)
  return withCodevalancheAgentDurableEventLogReadLock(paths, () => {
    const manifest = fs.existsSync(/*turbopackIgnore: true*/ paths.manifestPath)
      ? readCodevalancheAgentDurableEventLogManifest(rootDir) : null
    const checkpoint = manifest?.audit ? readCodevalancheAgentDurableEventLogVerifiedIndex(paths, manifest) : null
    if (checkpoint) return [...checkpoint.index.runIds]
    const walked = verifyCodevalancheAgentDurableEventLogAuditStreaming({ paths, manifest, buildIndex: true })
    if (walked.index) return [...walked.index.runIds]
    // Legacy and refused journals retain the snapshot reader's prefix semantics
    // without retaining event payloads merely to enumerate their run IDs.
    const ids = new Set<string>()
    scanCodevalancheAgentDurableEventLogJsonl({ filePath: paths.eventsPath, visit: (line) => {
      if (line.lineNumber > walked.verification.eventCount) return "stop"
      ids.add(parseCodevalancheAgentEventLine(line.text, line.lineNumber).runId)
    } })
    return [...ids]
  })
}

function toCodevalancheAgentEventLogVerification(
  verification: CodevalancheAgentDurableEventAuditVerification,
): CodevalancheAgentEventLogVerification {
  return {
    mode: verification.mode,
    verified: verification.verified,
    state: verification.state,
    verifiedCount: verification.eventCount,
    totalCount: verification.totalCount,
    reason: verification.reason,
    ...(verification.firstInvalidLine ? { firstInvalidLine: verification.firstInvalidLine } : {}),
  }
}

function assertCodevalancheAgentDurableEventLogVerifiedForMutation(paths: CodevalancheAgentDurableEventLogPaths): void {
  const manifest = fs.existsSync(/*turbopackIgnore: true*/ paths.manifestPath)
    ? readCodevalancheAgentDurableEventLogManifest(paths.rootDir)
    : null
  assertCodevalancheAgentEventLogVerificationAllowsMutation(
    withCodevalancheAgentDurableEventLogReadLock(
      paths,
      () => verifyCodevalancheAgentDurableEventLogAuditStreaming({ paths, manifest }).verification,
    ),
  )
}

/**
 * WHY A READER TAKES THE *EXCLUSIVE* APPEND LOCK.
 *
 * The obvious cheap win here would be "reads are not shared -- let concurrent
 * readers hydrate side by side". They cannot: hydrating ends by reading the
 * committed-version fingerprint of the bytes it just verified, and that
 * fingerprint only describes those bytes while no writer can land between the
 * walk and the capture -- which is what holding the append lock guarantees.
 * (Until #146 a hydrating reader also WROTE metadata, the year-2000 mtime seal;
 * captures are pure reads now, but the walk-then-capture pairing still needs
 * the exclusion.) What is safe -- and is what changed -- is waiting for the
 * hydration in proportion to the bytes it has to walk instead of a flat 2 s.
 */
function withCodevalancheAgentDurableEventLogReadLock<T>(
  paths: CodevalancheAgentDurableEventLogPaths,
  fn: () => T,
): T {
  return withCodevalancheFileLock({
    lockPath: path.join(paths.rootDir, "events.append.lock"),
    onHeld: "codevalanche_agent_event_log_append_lock_held",
    timeoutMs: resolveCodevalancheFileLockTimeoutMsForFiles([paths.eventsPath, paths.auditPath]),
    fn,
  })
}

