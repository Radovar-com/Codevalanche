import path from "node:path"

import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"
import { validateNextCodevalancheAgentEvent } from "./codevalancheAgentEventLogValidation.ts"
import {
  buildCodevalancheAgentDurableEventAuditEntry,
  buildCodevalancheAgentDurableEventLogHead,
  readCodevalancheAgentDurableEventLogAuditSecret,
  serializeCodevalancheAgentDurableEventLogHead,
} from "./codevalancheAgentDurableEventLogAudit.ts"
import {
  appendCodevalancheAgentDurableEventTransactionSteps,
  recoverCodevalancheAgentDurableEventTransactionIfPresent,
} from "./codevalancheAgentDurableEventLogTransaction.ts"
import {
  invalidateCodevalancheAgentDurableEventLogAppendCache,
  pinCodevalancheAgentDurableEventLogCacheRun,
  poisonCodevalancheAgentDurableEventLogAppendCache,
  readCodevalancheAgentDurableEventLogCommittedForAppend,
  readCodevalancheAgentDurableEventLogRunValidation,
  recordCodevalancheAgentDurableEventLogCacheAppend,
  unpinCodevalancheAgentDurableEventLogCacheRun,
  type CodevalancheAgentDurableEventLogAppendCache,
} from "./codevalancheAgentDurableEventLogCache.ts"
import { readCodevalancheAgentDurableEventLogManifestAtPaths } from "./codevalancheAgentDurableEventLogInitialization.ts"
import { writeCodevalancheAgentDurableEventLogCheckpoint } from "./codevalancheAgentDurableEventLogCheckpoint.ts"
import {
  assertCodevalancheRunLeaseAdmission,
  codevalancheRunLeaseGrantMatchesPayload,
} from "./codevalancheAgentRunLease.ts"
import {
  acquireCodevalancheFileLock,
  resolveCodevalancheFileLockTimeoutMsForFiles,
  settleCodevalancheFileLockSameProcessWork,
  readCodevalancheFileLockProcessOwnership,
} from "./codevalancheFileLock.ts"
import type { CodevalancheDurableSteps } from "./codevalancheAgentDurableSteps.ts"
import type { CodevalancheAgentDurableEventLogPaths } from "./codevalancheAgentDurableEventLog.ts"
import { isCodevalancheProjectsControlEvent, readCodevalancheProjectsControlLeaseGrant } from "../projects/codevalancheProjectsControlValidation.ts"

/** What one store hands every append: its paths, its verified cache and its lease identity. */
export type CodevalancheAgentDurableEventLogAppender = {
  paths: CodevalancheAgentDurableEventLogPaths
  cache: CodevalancheAgentDurableEventLogAppendCache
  leaseOwnerId: string
  leaseTtlMs?: number
  leaseNow?: () => string
}

const durableEventLogAppendLocks = new Set<string>()

/**
 * The jsonl store's append, as steps (codevalancheAgentDurableSteps.ts).
 *
 * Moved here unchanged from the store's `append` so that one body serves both
 * drivers: the store's synchronous `append` runs it with every fsync in place,
 * and the streamed append (codevalancheAgentDurableEventLogStreamedAppend.ts)
 * runs the very same steps with the fsyncs off the event loop. The in-process
 * append lock, `events.append.lock` and the run's lease lock are taken before
 * the first step and released after the last, whichever driver runs it.
 */
export function* appendCodevalancheAgentDurableEventSteps(
  appender: CodevalancheAgentDurableEventLogAppender,
  event: CodevalancheAgentEvent,
  /**
   * `events.append.lock`, already won by the caller (the streamed driver waits
   * for it from a timer, off the event loop). These steps own it from here:
   * released after the last step, or at once if they never reach it.
   */
  takenFileLock?: () => void,
): CodevalancheDurableSteps<void> {
  let unusedFileLock = takenFileLock
  try {
    const { paths } = appender
    const writer = readCodevalancheFileLockProcessOwnership(path.join(paths.rootDir, "durable.writer.lock"))
    // "abandoned" (its owner is provably gone, e.g. a SIGKILLed writer) fences nothing, like "missing".
    if (writer === "foreign" || writer === "unknown") throw new Error("durable_writer_requires_awaitable_append")
    if (appender.cache.poisoned) throw appender.cache.poisoned
    const appendLockPath = path.join(paths.rootDir, "events.append.lock")
    // Streamed chunks this process queued before this append are written first,
    // in order (a no-op when the streamed driver itself runs these steps).
    settleCodevalancheFileLockSameProcessWork(appendLockPath)
    const releaseAppendLock = acquireCodevalancheAgentDurableEventLogAppendLock(paths)
    try {
      const releaseFileLock = unusedFileLock ?? acquireCodevalancheFileLock({
        lockPath: appendLockPath,
        onHeld: "codevalanche_agent_event_log_append_lock_held",
        // The holder of this lock may be re-hydrating the whole signed log,
        // which is linear in its size. Wait for the work, not for a flat
        // constant that a large log makes impossible to meet.
        timeoutMs: resolveCodevalancheFileLockTimeoutMsForFiles([paths.eventsPath, paths.auditPath]),
        // Eight writers can make continuous progress for longer than one
        // holder's patience. Contention is not a failed durable append.
        progressPath: paths.headPath,
      })
      unusedFileLock = undefined
      try {
        yield* appendUnderLocks(appender, event)
      } finally {
        releaseFileLock()
      }
    } finally {
      releaseAppendLock()
    }
  } finally {
    unusedFileLock?.()
  }
}

function* appendUnderLocks(
  appender: CodevalancheAgentDurableEventLogAppender,
  event: CodevalancheAgentEvent,
): CodevalancheDurableSteps<void> {
  const { paths, cache: appendCache, leaseOwnerId } = appender
  // The paths were resolved once for this store; re-resolving them
  // here re-derived the anchor path (a stat walk, a realpath, a hash)
  // on every append, for the same manifest path.
  const currentManifest = readCodevalancheAgentDurableEventLogManifestAtPaths(paths)
  recoverCodevalancheAgentDurableEventTransactionIfPresent({ paths, manifest: currentManifest })
  const committed = readCodevalancheAgentDurableEventLogCommittedForAppend(paths, appendCache, currentManifest)
  const controlTakeover = readCodevalancheProjectsControlLeaseGrant(event)
  const observedLeaseNow = appender.leaseNow?.() || new Date().toISOString()
  // A prepared control grant pins the transaction's clock exactly, as the
  // existing native takeover helper does; preparing it did not claim the lease.
  const leaseNow = controlTakeover?.heartbeatAt || observedLeaseNow
  const takeoverPayload = event.kind === "lease.takeover" ? event.payload : controlTakeover
  const isTakeover = takeoverPayload !== undefined
  assertCodevalancheRunLeaseAdmission({
    rootDir: paths.rootDir,
    runId: event.runId,
    ownerId: leaseOwnerId,
    allowExpiredTakeover: isTakeover,
    now: observedLeaseNow,
  })
  if (controlTakeover && Date.parse(leaseNow) > Date.parse(observedLeaseNow)) {
    throw new Error("project_control_lease_grant_future_clock")
  }
  // A run being appended to is being WRITTEN, so it is pinned for
  // the duration: the byte budget may evict a run nobody is writing
  // to, never the one in flight. A refused append wrote nothing, so
  // it leaves the pin as it found it: a finished or parked run that
  // is refused a late event must not start holding back the
  // checkpoint for the rest of the process.
  const alreadyBeingWritten = appendCache.resident.pinned.has(event.runId)
  pinCodevalancheAgentDurableEventLogCacheRun(appendCache, event.runId)
  let eventLine: string
  let lastMac: string
  let writtenHead: string
  try {
    // The whole run's verdict, bounded by the EVENT (lane C9). This
    // used to re-read the run and validate all of it again on every
    // append -- ~14 ms at 3,000 events and growing, inside this lock,
    // on the sidecar's only thread. The run's committed events are
    // folded once per cache generation (the same read and the same
    // full validation as before), the fold moves by one event per
    // committed append, and the new event is checked against it:
    // the same accepted/refused set and the same error list as
    // validating `[...currentRunEvents, event]`.
    const validation = validateNextCodevalancheAgentEvent(
      readCodevalancheAgentDurableEventLogRunValidation(appendCache, event.runId),
      event,
    )
    if (!validation.ok) {
      throw new Error(`invalid_codevalanche_agent_event_log:${validation.errors.join(",")}`)
    }
    // Read once (same keyId check), sign three times: audit entry, head, transaction journal.
    const secret = currentManifest.audit
      && readCodevalancheAgentDurableEventLogAuditSecret(paths, currentManifest, currentManifest.audit.keyId)
    const audit = buildCodevalancheAgentDurableEventAuditEntry({
      paths,
      manifest: currentManifest,
      event,
      line: appendCache.verifiedLineCount + 1,
      previousMac: appendCache.lastMac,
      secret,
    })
    if (!audit) throw new Error("codevalanche_agent_event_log_append_requires_audit")
    eventLine = `${JSON.stringify(event)}\n`
    lastMac = audit.mac
    const auditLine = `${JSON.stringify(audit)}\n`
    const head = buildCodevalancheAgentDurableEventLogHead({
      paths,
      manifest: currentManifest,
      eventCount: appendCache.verifiedLineCount + 1,
      lastMac: audit.mac,
      eventsBytes: committed.eventsBytes + Buffer.byteLength(eventLine),
      auditBytes: committed.auditBytes + Buffer.byteLength(auditLine),
      secret,
    })
    writtenHead = serializeCodevalancheAgentDurableEventLogHead(head)
    try {
      yield* appendCodevalancheAgentDurableEventTransactionSteps({
        paths,
        eventLine,
        auditLine,
        head,
        manifest: currentManifest,
        secret,
        committed,
        lease: {
          runId: event.runId,
          ownerId: leaseOwnerId,
          now: leaseNow,
          ttlMs: appender.leaseTtlMs,
          allowTakeover: isTakeover,
          releaseOnCommit: isCodevalancheAgentRunTerminalEventKind(event.kind),
          validateGrant: (lease) => {
            if (lease.reason === "takeover" && !isTakeover) {
              throw new Error(`run_lease_takeover_event_required:${event.runId}:${lease.previousOwnerId || "unknown"}`)
            }
            if (isTakeover && (
              lease.reason !== "takeover" || !codevalancheRunLeaseGrantMatchesPayload(takeoverPayload, lease)
            )) {
              throw new Error(`run_lease_takeover_grant_mismatch:${event.runId}:${lease.reason}`)
            }
          },
        },
      })
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("codevalanche_agent_event_log_journal_rollback_failed:")) {
        poisonCodevalancheAgentDurableEventLogAppendCache(appendCache, error)
      }
      throw error
    }
  } catch (error) {
    if (!alreadyBeingWritten) unpinCodevalancheAgentDurableEventLogCacheRun(appendCache, event.runId)
    throw error
  }
  try {
    const written = { head: writtenHead, anchor: writtenHead } // both files got these bytes
    recordCodevalancheAgentDurableEventLogCacheAppend({ cache: appendCache, paths, eventLine, lastMac, written })
  } catch {
    invalidateCodevalancheAgentDurableEventLogAppendCache(appendCache)
  }
  // The run stays pinned from its first append until an append hands
  // it off: a terminal event, or an event after which nothing writes
  // the run until a PERSON answers (interrupted by a restart, waiting
  // on an approval, waiting on a question). That window is what
  // "being written" means; the byte budget may not drop a run inside
  // it. A parked run can wait for days -- a crash-interrupted one
  // waits for Continue/Stop -- and while it stayed pinned no other
  // run finishing in this process could publish a checkpoint, so the
  // next start walked the whole journal (lane L2-K, A4). The person's
  // answer is an append, and pins the run again.
  if (isCodevalancheProjectsControlEvent(event) || isCodevalancheAgentRunTerminalEventKind(event.kind) || isCodevalancheAgentRunHandedToPersonEvent(event)) {
    unpinCodevalancheAgentDurableEventLogCacheRun(appendCache, event.runId)
    // One checkpoint at quiescence, never on every streamed token:
    // only an append that hands a run off can reach it, and only when
    // no other run is being written. The append lock still binds
    // these positions to the committed bytes.
    const index = appendCache.index
    if (index && appendCache.resident.pinned.size === 0) {
      const count = index.frontier.verifiedLineCount
      writeCodevalancheAgentDurableEventLogCheckpoint(paths, currentManifest, {
        index,
        verification: {
          mode: "local_hmac_sha256", ok: true, verified: true, state: "clean",
          eventCount: count, signedEventCount: count, totalCount: count,
          lastMac: index.frontier.lastMac, reason: null,
        },
      })
    }
  }
}

/**
 * One append per journal root at a time in this process. A streamed append
 * holds it between its fsyncs; the settle above has already finished that one
 * for any other taker, so finding it held here is an append re-entered from
 * inside another, refused as before.
 */
function acquireCodevalancheAgentDurableEventLogAppendLock(paths: CodevalancheAgentDurableEventLogPaths): () => void {
  const key = path.resolve(paths.rootDir)
  if (durableEventLogAppendLocks.has(key)) {
    throw new Error("codevalanche_agent_event_log_append_already_in_progress")
  }
  durableEventLogAppendLocks.add(key)
  return () => {
    durableEventLogAppendLocks.delete(key)
  }
}

function isCodevalancheAgentRunTerminalEventKind(kind: CodevalancheAgentEvent["kind"]): boolean {
  return kind === "run.finished" || kind === "run.failed" || kind === "run.cancelled"
}

/**
 * An append after which nothing writes the run until a person answers.
 *
 * These are exactly the events the run-state reducer turns into a state that
 * waits on the user: `interrupted` (the start-up reconciliation's `tool.failed`
 * for a worker lost with the previous process -- no worker exists any more, only
 * Continue / Verify / Repeat / Stop move it), `waiting_approval` and
 * `waiting_user_input`. Keyed on the append itself, never on the run's state:
 * a run that keeps streaming after it asked (parallel tool output) is pinned
 * again by that very next append, so this can never turn a checkpoint per
 * streamed token into a checkpoint per question. It releases the append
 * cache's pin and nothing else -- no lease, no verdict, no event is touched.
 */
function isCodevalancheAgentRunHandedToPersonEvent(event: CodevalancheAgentEvent): boolean {
  if (event.kind === "approval.requested" || event.kind === "user_question.requested") return true
  // H112: Verify of the run's own record leaves the run interrupted, waiting
  // for the person's next choice; nothing writes it. (A choice handed to a new
  // run is followed by this run's end in the same request.)
  if (event.kind === "run.recovery.decision") {
    const payload = event.payload as { decision?: unknown; handoffRunId?: unknown } | null | undefined
    return payload?.decision === "verify" && payload.handoffRunId === undefined
  }
  if (event.kind !== "tool.failed") return false
  const error = (event.payload as { error?: { code?: unknown } } | null | undefined)?.error
  return error?.code === "external_agent_interrupted_by_runtime_restart"
}
