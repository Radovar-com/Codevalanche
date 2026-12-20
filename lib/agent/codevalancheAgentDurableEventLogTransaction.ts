import { randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { moveEntrySync, openAppendHandleSync, openExistingForWriteSync, openScratchFileSync, truncateDescriptorSync } from "../../desktop/bridge/durable-file-io.mjs"

import {
  createCodevalancheAgentDurableEventLogRecordMac,
  verifyCodevalancheAgentDurableEventLogRecordMac,
  writeCodevalancheAgentDurableEventLogHeadAtomic,
  writeCodevalancheAgentDurableEventLogHeadAtomicSteps,
} from "./codevalancheAgentDurableEventLogAudit.ts"
import {
  closeCodevalancheDurableHandle,
  runCodevalancheDurableStepsSync,
  type CodevalancheDurableSteps,
} from "./codevalancheAgentDurableSteps.ts"
import { fileSizeOrZero } from "./codevalancheAgentDurableEventLogFileUtils.ts"
import { writeAllToDescriptorSync } from "./codevalancheDescriptorWriteAll.ts"
import { verifyCodevalancheAgentDurableEventLogAuditStreaming } from "./codevalancheAgentDurableEventLogIndex.ts"
import { prepareContainedWriteUnderRootSync } from "../codevalanche/workspace/workspaceStoreFileTree.ts"
import {
  reconcileCodevalancheRunLeaseAfterDurableTransaction,
  withCodevalancheRunLeaseMutationSteps,
  type CodevalancheRunLeaseGrant,
  type CodevalancheRunLeaseSnapshot,
} from "./codevalancheAgentRunLease.ts"
import type {
  CodevalancheAgentDurableEventLogHead,
  CodevalancheAgentDurableEventLogManifest,
  CodevalancheAgentDurableEventLogPaths,
} from "./codevalancheAgentDurableEventLog.ts"

type CodevalancheAgentDurableEventTransactionJournal = {
  v: 1
  previousHead: CodevalancheAgentDurableEventLogHead
  nextHead: CodevalancheAgentDurableEventLogHead
  runId: string
  leaseGrant: CodevalancheRunLeaseGrant
  previousLease: CodevalancheRunLeaseSnapshot | null
  releaseLeaseOnCommit: boolean
  mac: string
}

type CodevalancheAgentDurableEventTransactionJournalPayload = Omit<CodevalancheAgentDurableEventTransactionJournal, "mac">

const CODEVALANCHE_AGENT_DURABLE_TRANSACTION_MAC_DOMAIN = "codevalanche-agent-durable-event-transaction-v1"

type CodevalancheAgentDurableEventTransactionInput = {
  paths: CodevalancheAgentDurableEventLogPaths
  eventLine: string
  auditLine: string
  head: CodevalancheAgentDurableEventLogHead
  manifest: CodevalancheAgentDurableEventLogManifest
  lease: {
    runId: string
    ownerId: string
    now: string
    ttlMs?: number
    allowTakeover: boolean
    releaseOnCommit: boolean
    validateGrant: (grant: CodevalancheRunLeaseGrant) => void
  }
  /**
   * The committed state the caller read under the append lock it still holds
   * (`readCodevalancheAgentDurableEventLogCommittedArtifacts`): the raw head and
   * anchor and the two journal sizes. Supplied, they are the rollback copies
   * and offsets; absent, they are read here, as before. Both are the same
   * bytes -- no writer can move them while that lock is held. A head or anchor
   * the caller found missing (null) is read here, and refused, as before.
   */
  committed?: { head: string | null; anchor: string | null; eventsBytes: number; auditBytes: number }
  /** The audit secret the caller already read for this append (see the audit builders). */
  secret?: string
}

/**
 * The append transaction with each fsync yielded (codevalancheAgentDurableSteps.ts):
 * the same writes, renames and fsyncs in the same order, whichever driver runs
 * them, under the lease lock for the whole sequence. A failure -- an fsync's
 * included -- rolls back synchronously, exactly as before.
 */
export function* appendCodevalancheAgentDurableEventTransactionSteps(
  input: CodevalancheAgentDurableEventTransactionInput,
): CodevalancheDurableSteps<CodevalancheRunLeaseGrant> {
  const committed = input.committed
  const previousEventsSize = committed ? committed.eventsBytes : fileSizeOrZero(input.paths.eventsPath)
  const previousAuditSize = committed ? committed.auditBytes : fileSizeOrZero(input.paths.auditPath)
  const previousHead = committed?.head ?? fs.readFileSync(/*turbopackIgnore: true*/ input.paths.headPath, "utf8")
  const previousAnchor = committed?.anchor ?? fs.readFileSync(/*turbopackIgnore: true*/ input.paths.anchorPath, "utf8")
  return yield* withCodevalancheRunLeaseMutationSteps({
    rootDir: input.paths.rootDir,
    runId: input.lease.runId,
    ownerId: input.lease.ownerId,
    now: input.lease.now,
    ttlMs: input.lease.ttlMs,
    allowTakeover: input.lease.allowTakeover,
    fn: function* (lease) {
      input.lease.validateGrant(lease.grant)
      const journalPayload: CodevalancheAgentDurableEventTransactionJournalPayload = {
        v: 1,
        previousHead: parseHead(previousHead, "previous_head"),
        nextHead: input.head,
        runId: input.lease.runId,
        leaseGrant: lease.grant,
        previousLease: lease.previousLease,
        releaseLeaseOnCommit: input.lease.releaseOnCommit,
      }
      const journal: CodevalancheAgentDurableEventTransactionJournal = {
        ...journalPayload,
        mac: createCodevalancheAgentDurableEventLogRecordMac({
          paths: input.paths,
          manifest: input.manifest,
          domain: CODEVALANCHE_AGENT_DURABLE_TRANSACTION_MAC_DOMAIN,
          payload: journalPayload,
          ...(input.secret === undefined ? {} : { secret: input.secret }),
        }),
      }
      yield* writeTransactionJournalSteps(input.paths.transactionPath, journal)
      try {
        yield* lease.commitLease()
        yield* appendAndSyncSteps(input.paths.eventsPath, input.eventLine)
        yield* appendAndSyncSteps(input.paths.auditPath, input.auditLine)
        yield* writeCodevalancheAgentDurableEventLogHeadAtomicSteps(input.paths.headPath, input.head)
        yield* writeCodevalancheAgentDurableEventLogHeadAtomicSteps(input.paths.anchorPath, input.head)
      } catch (error) {
        try {
          truncateAndSync(input.paths.eventsPath, previousEventsSize)
          truncateAndSync(input.paths.auditPath, previousAuditSize)
          writeCodevalancheAgentDurableEventLogHeadAtomic(input.paths.headPath, previousHead)
          writeCodevalancheAgentDurableEventLogHeadAtomic(input.paths.anchorPath, previousAnchor)
          runCodevalancheDurableStepsSync(lease.restoreLease())
          removeTransactionJournal(input.paths.transactionPath)
        } catch (rollbackError) {
          throw new Error(`codevalanche_agent_event_log_journal_rollback_failed:${String(rollbackError)}`, { cause: error })
        }
        throw error
      }
      let leaseCleanupComplete = true
      if (input.lease.releaseOnCommit) {
        try {
          lease.releaseLease()
        } catch {
          leaseCleanupComplete = false
        }
      }
      if (leaseCleanupComplete) {
        try {
          removeTransactionJournal(input.paths.transactionPath)
        } catch {
          // Head + anchor already commit the append; recovery clears a stale journal.
        }
      }
      return lease.grant
    },
  })
}

export function recoverCodevalancheAgentDurableEventTransactionIfPresent(input: {
  paths: CodevalancheAgentDurableEventLogPaths
  manifest: CodevalancheAgentDurableEventLogManifest
}): void {
  if (!fs.existsSync(/*turbopackIgnore: true*/ input.paths.transactionPath)) return
  const journal = readTransactionJournal(input)
  const anchor = parseHead(fs.readFileSync(/*turbopackIgnore: true*/ input.paths.anchorPath, "utf8"), "anchor")
  const target = headsEqual(anchor, journal.nextHead) ? journal.nextHead
    : headsEqual(anchor, journal.previousHead) ? journal.previousHead
    : null
  if (!target) throw new Error("codevalanche_agent_event_log_transaction_anchor_mismatch")
  if (target === journal.nextHead && !isForwardAppend(journal.previousHead, journal.nextHead)) {
    throw new Error("codevalanche_agent_event_log_transaction_invalid_transition")
  }
  verifyCommittedPrefix({ ...input, head: target })
  truncateAndSync(input.paths.eventsPath, target.eventsBytes)
  truncateAndSync(input.paths.auditPath, target.auditBytes)
  writeCodevalancheAgentDurableEventLogHeadAtomic(input.paths.headPath, target)
  writeCodevalancheAgentDurableEventLogHeadAtomic(input.paths.anchorPath, target)
  // Lot G — G2 (REL-01): the full post-recovery check streams too.
  const verification = verifyCodevalancheAgentDurableEventLogAuditStreaming({
    paths: input.paths,
    manifest: input.manifest,
  }).verification
  if (!verification.verified || verification.state !== "clean") {
    throw new Error(`codevalanche_agent_event_log_transaction_recovery_failed:${verification.state}:${verification.reason || "unknown"}`)
  }
  reconcileCodevalancheRunLeaseAfterDurableTransaction({
    rootDir: input.paths.rootDir,
    runId: journal.runId,
    expectedGrant: journal.leaseGrant,
    previousLease: journal.previousLease,
    committed: headsEqual(target, journal.nextHead),
    releaseOnCommit: journal.releaseLeaseOnCommit,
  })
  removeTransactionJournal(input.paths.transactionPath)
}

/**
 * Lot G — G2 (REL-01): proves, IN PLACE and by streaming, that the first
 * `head.eventsBytes` of events.jsonl and `head.auditBytes` of the audit file
 * are exactly the chain `head` signs.
 *
 * This used to read both files whole, write a full copy of them as a "probe"
 * and verify the copy through a reader that decoded the journal into ONE
 * string. Past Node's 536,870,888-character string limit that threw, the log
 * was refused for mutation, and no run could start until someone deleted the
 * transaction journal by hand; below it, recovery still cost a whole read, a
 * whole copy on disk and a second walk. The walk below reads no byte past the
 * committed bounds and holds one line at a time; the verdict rules are the
 * streaming verifier's, which the chunked-verification test pins to the old
 * whole-file verdicts.
 */
function verifyCommittedPrefix(input: {
  paths: CodevalancheAgentDurableEventLogPaths
  manifest: CodevalancheAgentDurableEventLogManifest
  head: CodevalancheAgentDurableEventLogHead
}): void {
  if (
    fileSizeOrZero(input.paths.eventsPath) < input.head.eventsBytes
    || fileSizeOrZero(input.paths.auditPath) < input.head.auditBytes
  ) {
    throw new Error("codevalanche_agent_event_log_transaction_recovery_truncated_prefix")
  }
  const verification = verifyCodevalancheAgentDurableEventLogAuditStreaming({
    paths: input.paths,
    manifest: input.manifest,
    committedPrefix: input.head,
  }).verification
  if (!verification.verified || verification.state !== "clean") {
    throw new Error(`codevalanche_agent_event_log_transaction_prefix_invalid:${verification.state}:${verification.reason || "unknown"}`)
  }
}

function* writeTransactionJournalSteps(
  journalPath: string,
  journal: CodevalancheAgentDurableEventTransactionJournal,
): CodevalancheDurableSteps<void> {
  if (fs.existsSync(/*turbopackIgnore: true*/ journalPath)) throw new Error("codevalanche_agent_event_log_transaction_already_present")
  yield* writeAtomicAndSyncSteps(journalPath, `${JSON.stringify(journal, null, 2)}\n`)
}

function readTransactionJournal(input: {
  paths: CodevalancheAgentDurableEventLogPaths
  manifest: CodevalancheAgentDurableEventLogManifest
}): CodevalancheAgentDurableEventTransactionJournal {
  const parsed = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ input.paths.transactionPath, "utf8")) as CodevalancheAgentDurableEventTransactionJournal
  const expectedKeys = [
    "v", "previousHead", "nextHead", "runId", "leaseGrant", "previousLease", "releaseLeaseOnCommit", "mac",
  ].sort()
  const actualKeys = Object.keys(parsed as unknown as Record<string, unknown>).sort()
  if (
    parsed.v !== 1
    || !parsed.previousHead
    || !parsed.nextHead
    || !parsed.runId
    || !parsed.leaseGrant
    || typeof parsed.releaseLeaseOnCommit !== "boolean"
    || actualKeys.length !== expectedKeys.length
    || !actualKeys.every((key, index) => key === expectedKeys[index])
  ) {
    throw new Error("codevalanche_agent_event_log_transaction_invalid")
  }
  const { mac, ...payload } = parsed
  if (!verifyCodevalancheAgentDurableEventLogRecordMac({
    paths: input.paths,
    manifest: input.manifest,
    domain: CODEVALANCHE_AGENT_DURABLE_TRANSACTION_MAC_DOMAIN,
    payload,
    mac,
  })) throw new Error("codevalanche_agent_event_log_transaction_mac_mismatch")
  return parsed
}

function* writeAtomicAndSyncSteps(filePath: string, contents: string): CodevalancheDurableSteps<void> {
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  // Re-check containment immediately before the temp write and again before
  // the rename: they are separate side effects, and a junction swapped onto
  // the target's directory chain between them would redirect the journal.
  const containedTempPath = prepareContainedWriteUnderRootSync({
    containmentRoot: path.dirname(filePath),
    filePath: tempPath,
    refusalLabel: "Codevalanche agent event transaction journal temp file",
    createParentDirectory: false,
  })
  let handle: number | null = openScratchFileSync(/*turbopackIgnore: true*/ containedTempPath, "wx", 0o600)
  let published = false
  try {
    writeAllToDescriptorSync(handle, contents)
    yield { fsync: handle }
    closeCodevalancheDurableHandle(handle)
    handle = null
    const containedJournalPath = prepareContainedWriteUnderRootSync({
      containmentRoot: path.dirname(filePath),
      filePath,
      refusalLabel: "Codevalanche agent event transaction journal",
      createParentDirectory: false,
    })
    moveEntrySync(containedTempPath, containedJournalPath)
    published = true
  } finally {
    if (handle !== null) closeCodevalancheDurableHandle(handle)
    // The temporary name was created `wx` under a fresh UUID; once renamed it
    // no longer exists, so only a failed publish has one to remove.
    if (!published) fs.rmSync(/*turbopackIgnore: true*/ tempPath, { force: true })
  }
}

function* appendAndSyncSteps(filePath: string, contents: string): CodevalancheDurableSteps<void> {
  // Re-check containment immediately before the append: the transaction
  // bookkeeping between resolve and write is a check-then-use window.
  const containedPath = prepareContainedWriteUnderRootSync({
    containmentRoot: path.dirname(filePath),
    filePath,
    refusalLabel: "Codevalanche agent event log append",
    createParentDirectory: false,
  })
  const handle = openAppendHandleSync(/*turbopackIgnore: true*/ containedPath, "a")
  try {
    writeAllToDescriptorSync(handle, contents)
    yield { fsync: handle }
  } finally {
    closeCodevalancheDurableHandle(handle)
  }
}

function truncateAndSync(filePath: string, size: number): void {
  const handle = openExistingForWriteSync(/*turbopackIgnore: true*/ filePath, "r+")
  try {
    truncateDescriptorSync(handle, size)
    fs.fsyncSync(handle)
  } finally {
    fs.closeSync(handle)
  }
}

function removeTransactionJournal(journalPath: string): void {
  fs.rmSync(/*turbopackIgnore: true*/ journalPath, { force: true })
}

function parseHead(source: string, label: string): CodevalancheAgentDurableEventLogHead {
  try {
    return JSON.parse(source) as CodevalancheAgentDurableEventLogHead
  } catch {
    throw new Error(`codevalanche_agent_event_log_transaction_invalid_${label}`)
  }
}

function headsEqual(left: CodevalancheAgentDurableEventLogHead, right: CodevalancheAgentDurableEventLogHead): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

/**
 * One appended event, or (1.1.85.3) a native group commit: consecutive events of
 * the transaction's run under one transaction. The streaming walk of the committed
 * prefix still authenticates every line up to `next`.
 */
function isForwardAppend(previous: CodevalancheAgentDurableEventLogHead, next: CodevalancheAgentDurableEventLogHead): boolean {
  return previous.logId === next.logId
    && previous.keyId === next.keyId
    && Number.isSafeInteger(next.eventCount)
    && next.eventCount > previous.eventCount
    && next.eventsBytes > previous.eventsBytes
    && next.auditBytes > previous.auditBytes
}
