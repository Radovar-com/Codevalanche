import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { createExclusiveHandleSync, openExistingForWriteSync, openScratchFileSync, truncateDescriptorSync, writeToDescriptorSync } from "../../desktop/bridge/durable-file-io.mjs"

import {
  resolveCodevalancheAgentDurableEventLogPaths,
  type CodevalancheAgentDurableEventAuditVerification,
  type CodevalancheAgentDurableEventLogHead,
  type CodevalancheAgentDurableEventLogManifest,
  type CodevalancheAgentDurableEventLogPaths,
} from "./codevalancheAgentDurableEventLog.ts"
import {
  buildCodevalancheAgentDurableEventLogHead,
  buildCodevalancheAgentDurableEventAuditEntry,
  readCodevalancheAgentDurableEventLogAuditSecret,
  serializeCodevalancheAgentDurableEventLogHead,
} from "./codevalancheAgentDurableEventLogAudit.ts"
import {
  CODEVALANCHE_AGENT_ARCHIVE_LEDGER_DIGEST_SEED,
  createCodevalancheAgentArchiveLedgerCheck,
  encodeCodevalancheAgentArchiveLedgerBitmap,
  foldCodevalancheAgentArchiveLedgerDigest,
  isCodevalancheAgentArchiveLedgerBitSet,
  parseCodevalancheAgentDurableEventLogArchiveLedger,
  readCodevalancheAgentDurableEventLogArchiveLedgerRaw,
  serializeCodevalancheAgentDurableEventLogArchiveLedger,
  setCodevalancheAgentArchiveLedgerBit,
  signCodevalancheAgentDurableEventLogArchiveLedger,
  type CodevalancheAgentArchiveLedgerCheck,
  type CodevalancheAgentDurableEventLogArchiveLedger,
} from "./codevalancheAgentDurableEventLogArchiveLedger.ts"
import {
  createCodevalancheAgentJournalArchiveWriter,
  hashCodevalancheAgentJournalArchiveLine,
  readCodevalancheAgentJournalArchiveMember,
  resolveCodevalancheAgentJournalArchivePaths,
  type CodevalancheAgentJournalArchiveIndex,
} from "./codevalancheAgentDurableEventLogArchive.ts"
import {
  captureCodevalancheAgentDurableEventLogCacheVersion,
  readCodevalancheAgentDurableEventLogCommittedArtifacts,
} from "./codevalancheAgentDurableEventLogCacheVersion.ts"
import { writeCodevalancheAgentDurableEventLogCheckpoint } from "./codevalancheAgentDurableEventLogCheckpoint.ts"
import {
  readCodevalancheAgentJournalHeldRunIds,
  selectCodevalancheAgentJournalCompactionRuns,
  type CodevalancheAgentJournalCompactionHeldRuns,
} from "./codevalancheAgentDurableEventLogCompactionCatchUp.ts"
import {
  CODEVALANCHE_AGENT_JOURNAL_BACKUP_MANIFEST,
  CODEVALANCHE_AGENT_JOURNAL_BACKUPS_DIR as BACKUPS_DIR,
  CODEVALANCHE_AGENT_JOURNAL_COMPACTION_LOCK,
  containedUnderJournalRoot,
  copyPrefix,
  labelCodevalancheAgentJournalCompactionBackup,
  readCodevalancheAgentJournalCompactionBackup,
  removeCodevalancheAgentJournalCompactionBackup,
  removeCommittedCodevalancheAgentJournalCompactionBackups,
  removeRestoringTemps,
  renameWithRetry,
  sha256OfFile,
  swapCodevalancheAgentJournalUnderLocks,
  walkCodevalancheAgentJournalAfterSwap,
  writeDurably,
  type CodevalancheAgentJournalCompactionBackup,
  type CodevalancheAgentJournalSwapFault,
} from "./codevalancheAgentDurableEventLogCompactionRecovery.ts"
import {
  createCodevalancheAgentJournalCompactionLineContext,
  planCodevalancheAgentJournalCompactionLine,
} from "./codevalancheAgentDurableEventLogCompactionLine.ts"
export {
  createCodevalancheAgentJournalCompactionLineContext,
  planCodevalancheAgentJournalCompactionLine,
  type CodevalancheAgentJournalCompactionLineContext,
} from "./codevalancheAgentDurableEventLogCompactionLine.ts"
import { fileSizeOrZero } from "./codevalancheAgentDurableEventLogFileUtils.ts"
import { recordCodevalancheAgentDurableEventLogIndexAppend, verifyCodevalancheAgentDurableEventLogAuditStreaming, type CodevalancheAgentDurableEventLogIndex } from "./codevalancheAgentDurableEventLogIndex.ts"
import { initializeCodevalancheAgentDurableEventLogAtPathsWithVerification } from "./codevalancheAgentDurableEventLogInitialization.ts"
import { extendCodevalancheAgentDurableEventLogIndexTail } from "./codevalancheAgentDurableEventLogIndexTail.ts"
import { scanCodevalancheAgentDurableEventLogJsonl } from "./codevalancheAgentDurableEventLogScan.ts"
import { createCodevalancheJournalSecretMasker, type CodevalancheJournalSecretMasker } from "./codevalancheAgentJournalSecretMask.ts"
import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"
import { isCodevalancheFileLockHeldError, resolveCodevalancheFileLockTimeoutMsForFiles, withCodevalancheFileLock } from "./codevalancheFileLock.ts"

/**
 * A (owner, 12 Oct 2026): journal history is ARCHIVED, never deleted.
 *
 * For runs that FINISHED more than seven days ago (and that no worker or
 * lease holds), the live journal keeps
 * every structural event -- run start and end, tool requested / started /
 * exited / failed / resolved, approvals and refusals, plans, proposed diffs and
 * their decision, questions, the final answer (`codevalanche.*` stdout frames)
 * and the summary -- and moves only the raw stream (raw `tool.stdout` and
 * `tool.stderr`, `stream_json` evidence, the old byte-for-byte `line`
 * duplicate) into a compressed archive the boot path never reads. Each moved
 * event leaves a stub in its place (same run, seq, kind and envelope, empty
 * text), so the journal keeps one line per audit entry and every reader keeps
 * a contiguous run. Secrets in what is kept and in what is archived are masked
 * (#142). Never touched: the audit file, any run that is not finished or waits
 * for the user, and everything of the last seven days.
 *
 * THE ORDER IS THE SAFETY:
 *   1. open the journal the normal way (recovery, then checkpoint or full walk)
 *      and take a snapshot of its committed head under the append lock;
 *   2. plan with a read-only pass; skip unless enough would move;
 *   3. check free space for the backup + new journal + archive, or refuse;
 *   4. BACKUP: a byte copy of `events.jsonl` (plus head, anchor, ledger,
 *      manifest), verified by re-reading it, kept as long as a swap may need it;
 *   5. write the new journal and the archive to temp files, streaming;
 *   6. verify: the new journal walks clean against the audit chain with the new
 *      ledger, its rebuilt index has the same runs and event counts, and every
 *      archived record re-reads and hashes to its audit entry;
 *   7. catch up: the lines appended since the snapshot are copied verbatim
 *      after it -- first without locks, then, under the same two locks every
 *      journal writer takes, the last few, and the atomic swap
 *      (`...CompactionRecovery.ts`) in the same hold. Other runs keep working
 *      throughout; a run this pass archives may not gain a line or a lease
 *      (`...CompactionCatchUp.ts`, 22 Oct 2026);
 *   8. open again (writes the checkpoint the app adopts without a walk);
 *   9. #182: walk the swapped journal as it lies on disk; clean, the backup
 *      goes (it holds the secrets the pass masked), else it is kept and says why.
 * Any failure before 7 leaves the original untouched; a kill during 7 is
 * finished or rolled back by the next open; a kill after 7 leaves a committed
 * backup the next start or pass removes.
 */

const DAY_MS = 24 * 60 * 60 * 1000
export const CODEVALANCHE_AGENT_JOURNAL_COMPACTION_DEFAULTS = Object.freeze({
  retainMs: 7 * DAY_MS,
  thresholdBytes: 200 * 1024 * 1024,
  /**
   * Batch old output once this much can leave the hot journal. A smaller
   * batch also qualifies when it brings the file back below thresholdBytes.
   */
  minArchivableBytes: 8 * 1024 * 1024,
  minArchivableFraction: 0,
  marginBytes: 256 * 1024 * 1024,
  /** A journal checked and found not worth compacting is checked again after this much growth or time. */
  recheckGrowthBytes: 8 * 1024 * 1024,
  recheckAfterMs: DAY_MS,
})
const STATE_FILE = "events.compaction-state.json"
const WRITE_CHUNK_BYTES = 1024 * 1024

export type CodevalancheAgentJournalCompactionStep =
  | "backup-written" | "rewrite-midway" | "verified" | "caught-up" | "swapped"
  | Parameters<CodevalancheAgentJournalSwapFault>[0]

export type CodevalancheAgentJournalCompactionInput = {
  rootDir: string
  auditKeyPath?: string
  nowMs?: number
  retainMs?: number
  thresholdBytes?: number
  minArchivableBytes?: number
  minArchivableFraction?: number
  marginBytes?: number
  /** Ignore the size threshold and the re-check pacing (an explicit request, and tests). */
  force?: boolean
  /** Free bytes on the journal's volume; null when unknown. Default: `fs.statfsSync`. */
  readFreeBytes?: (directory: string) => number | null
  /** Test seam: called at each step; throwing simulates a kill there. */
  fault?: (step: CodevalancheAgentJournalCompactionStep) => void
}

export type CodevalancheAgentJournalCompactionResult = {
  outcome: "skipped" | "refused" | "aborted" | "committed"
  reason: string
  beforeBytes: number
  afterBytes: number | null
  eligibleRuns: number
  archivedEvents: number
  maskedEvents: number
  /** Raw bytes of the original lines that moved into the archive. */
  archivedBytes: number
  backupDir: string | null
  /** #182: this pass's backup was removed once its swapped journal walked clean. */
  backupRemoved: boolean
  /** Backup folders this pass removed: its own, and committed ones earlier passes left. */
  removedBackups: number
  archivePath: string | null
  archiveBytes: number | null
  requiredBytes: number | null
  freeBytes: number | null
  /** What the plan expected the pass to save; set once it was estimated. */
  estimatedSavedBytes: number | null
  /** Lines other writers appended during the pass, carried into the new journal. */
  caughtUpEvents: number
  /** Why the other runs stayed as they were (22 Oct 2026: "nothing_to_archive" at 430 MB said nothing more). */
  heldRuns: CodevalancheAgentJournalCompactionHeldRuns | null
  durationMs: number
}

type Snapshot = {
  head: CodevalancheAgentDurableEventLogHead
  headRaw: string
  anchorRaw: string
  version: string
  manifestRaw: string
}

export function runCodevalancheAgentJournalCompaction(input: CodevalancheAgentJournalCompactionInput): CodevalancheAgentJournalCompactionResult {
  const startedAt = performance.now()
  const options = { ...CODEVALANCHE_AGENT_JOURNAL_COMPACTION_DEFAULTS, ...definedOnly(input) }
  const nowMs = input.nowMs ?? Date.now()
  const paths = resolveCodevalancheAgentDurableEventLogPaths(input.rootDir)
  const result: CodevalancheAgentJournalCompactionResult = {
    outcome: "skipped", reason: "", beforeBytes: fileSizeOrZero(paths.eventsPath), afterBytes: null,
    eligibleRuns: 0, archivedEvents: 0, maskedEvents: 0, archivedBytes: 0, backupDir: null, backupRemoved: false, removedBackups: 0,
    archivePath: null, archiveBytes: null, requiredBytes: null, freeBytes: null,
    estimatedSavedBytes: null, caughtUpEvents: 0, heldRuns: null, durationMs: 0,
  }
  const finish = (outcome: CodevalancheAgentJournalCompactionResult["outcome"], reason: string) => {
    result.outcome = outcome
    result.reason = reason
    result.durationMs = Math.round(performance.now() - startedAt)
    return result
  }
  if (!fs.existsSync(/*turbopackIgnore: true*/ paths.manifestPath)) return finish("skipped", "no_journal")
  if (!input.force && result.beforeBytes < options.thresholdBytes) return finish("skipped", "below_threshold")
  const paced = readState(paths)
  // A refusal for lack of disk space is retried on the next pass: freed space must not wait 24 h.
  if (!input.force && paced && paced.outcome !== "committed" && paced.reason !== "insufficient_space"
    && result.beforeBytes - paced.eventsBytes < options.recheckGrowthBytes && nowMs - paced.checkedAtMs < options.recheckAfterMs) {
    return finish("skipped", "recently_checked")
  }
  try {
    // One compaction per journal at a time, whichever process asks.
    return withCodevalancheFileLock({
      lockPath: path.join(/*turbopackIgnore: true*/ paths.rootDir, CODEVALANCHE_AGENT_JOURNAL_COMPACTION_LOCK),
      onHeld: COMPACTION_LOCK_HELD,
      timeoutMs: 250,
      fn: () => compactLocked({ input, options, nowMs, paths, result, finish }),
    })
  } catch (error) {
    if (!isCodevalancheFileLockHeldError(error)) throw error
    const ours = error.message.startsWith(COMPACTION_LOCK_HELD)
    return finish(ours ? "skipped" : "aborted", ours ? "already_running" : "journal_busy")
  }
}

const COMPACTION_LOCK_HELD = "codevalanche_agent_journal_compaction_lock_held"

type Planned = {
  manifest: CodevalancheAgentDurableEventLogManifest & { audit: NonNullable<CodevalancheAgentDurableEventLogManifest["audit"]> }
  snapshot: Snapshot
  eligibleRunIds: Set<string>
  heldBack: CodevalancheAgentJournalCompactionHeldRuns
  eligibleLines: Uint8Array
  /** runId -> event count, from the verified index the plan was made from. */
  expectedRuns: Map<string, number>
  expectedIdCounters: Map<string, number>
}

/**
 * Steps 1-2 in their own frame, so the opened index (the position of every
 * event, the largest thing the pass holds) is garbage once the plan is drawn:
 * what survives is one bit per line and one count per run.
 */
function openAndPlan(input: CodevalancheAgentJournalCompactionInput, paths: CodevalancheAgentDurableEventLogPaths, nowMs: number, retainMs: number): Planned | string {
  // Open exactly as the app does: swap recovery, append recovery, checkpoint or walk.
  const opened = initializeCodevalancheAgentDurableEventLogAtPathsWithVerification(paths, {
    createdAt: new Date(nowMs).toISOString(),
    ...(input.auditKeyPath ? { auditKeyPath: input.auditKeyPath } : {}),
  })
  const manifest = opened.manifest
  if (!manifest.audit || !opened.verification || !opened.verifiedRead) return "unsigned_or_empty"
  const index = opened.verifiedRead.index
  const snapshot = withJournalLocks(paths, () => {
    const taken = takeSnapshot(paths)
    // Writers kept appending since the open: the index follows them to the
    // snapshot (each new line checked as a walk checks it), or the pass waits.
    if (taken.version === opened.verifiedRead?.committedVersion) return taken
    return extendCodevalancheAgentDurableEventLogIndexTail({ paths, manifest, index, committedVersion: taken.version }) ? taken : null
  })
  if (!snapshot) return "journal_changed"
  const eventCount = snapshot.head.eventCount
  const { eligible, heldBack } = selectCodevalancheAgentJournalCompactionRuns(index, nowMs - retainMs, readCodevalancheAgentJournalHeldRunIds(paths.rootDir))
  const eligibleLines = new Uint8Array(Math.ceil(eventCount / 8))
  for (const runId of eligible) {
    for (const lineNumber of index.runs.get(runId)?.lineNumbers ?? []) {
      if (lineNumber <= eventCount) setCodevalancheAgentArchiveLedgerBit(eligibleLines, lineNumber)
    }
  }
  const expectedRuns = new Map<string, number>()
  for (const summary of index.summaries.values()) expectedRuns.set(summary.runId, summary.eventCount)
  return {
    manifest: manifest as Planned["manifest"], snapshot, eligibleRunIds: eligible, heldBack, eligibleLines, expectedRuns,
    expectedIdCounters: new Map(index.idCounters),
  }
}

function compactLocked(context: {
  input: CodevalancheAgentJournalCompactionInput
  options: typeof CODEVALANCHE_AGENT_JOURNAL_COMPACTION_DEFAULTS
  nowMs: number
  paths: CodevalancheAgentDurableEventLogPaths
  result: CodevalancheAgentJournalCompactionResult
  finish: (outcome: CodevalancheAgentJournalCompactionResult["outcome"], reason: string) => CodevalancheAgentJournalCompactionResult
}): CodevalancheAgentJournalCompactionResult {
  const { input, options, nowMs, paths, result, finish } = context
  // A fault is a test-simulated kill: like a real one, it leaves every file as it
  // is for the next open to finish or undo. Only a real error cleans up here.
  let killed = false
  const fault = input.fault
    ? (step: CodevalancheAgentJournalCompactionStep) => { try { input.fault?.(step) } catch (error) { killed = true; throw error } }
    : undefined
  // n10 H2.5 with #182: only a restore's unmasked temps go; the masked temps an
  // earlier stopped pass left stay for the owner's Delete on Disk space.
  removeRestoringTemps(paths)

  // 1-2. Open, snapshot, and which lines of which runs.
  const planned = openAndPlan(input, paths, nowMs, options.retainMs)
  if (typeof planned === "string") return finish(planned === "journal_changed" ? "aborted" : "skipped", planned)
  const { manifest, snapshot, eligibleLines, expectedRuns, expectedIdCounters } = planned
  const { eventCount, eventsBytes, auditBytes } = snapshot.head
  // #182: opened clean, any swap recovered: committed backups earlier passes left go now.
  result.removedBackups += removeCommittedCodevalancheAgentJournalCompactionBackups(paths)
  result.eligibleRuns = planned.eligibleRunIds.size
  result.heldRuns = planned.heldBack
  // A run a worker or a lease still holds is never touched; when it is all that
  // stands between this pass and the archive, the pass is retried, not paced.
  const nothingToArchive = () => planned.heldBack.held > 0
    ? finish("aborted", "run_held")
    : recordState(paths, nowMs, finish("skipped", "nothing_to_archive"))
  if (planned.eligibleRunIds.size === 0) return nothingToArchive()
  const secret = readCodevalancheAgentDurableEventLogAuditSecret(paths, manifest, manifest.audit.keyId)
  const oldLedgerRaw = readCodevalancheAgentDurableEventLogArchiveLedgerRaw(paths)
  const oldLedger = oldLedgerRaw === null ? null : parseCodevalancheAgentDurableEventLogArchiveLedger({ raw: oldLedgerRaw, manifest, secret })
  const masker = createCodevalancheJournalSecretMasker(secret, false)
  const estimate = estimateSavings({ paths, eventsBytes, eligibleLines, oldLedger, masker })
  result.estimatedSavedBytes = estimate.savedBytes
  const batch = Math.max(options.minArchivableBytes, eventsBytes * options.minArchivableFraction)
  const toBudget = Math.max(0, eventsBytes - options.thresholdBytes) + 1
  const worthIt = estimate.savedBytes >= Math.min(batch, toBudget)
  if (estimate.rewrittenLines === 0 || (!input.force && !worthIt)) return nothingToArchive()

  // 3. Free space, before a single byte is written.
  const reusable = findReusableBackup(paths, manifest, snapshot)
  const backupBytes = reusable ? eventsBytes - reusable.backup.eventsBytes : eventsBytes
  result.requiredBytes = backupBytes + (eventsBytes - estimate.savedBytes) + estimate.archivedRawBytes + options.marginBytes
  result.freeBytes = (input.readFreeBytes ?? readVolumeFreeBytes)(paths.rootDir)
  if (result.freeBytes !== null && result.freeBytes < result.requiredBytes) return recordState(paths, nowMs, finish("refused", "insufficient_space"))

  // 4. Backup first.
  const backup = writeBackup({ paths, manifest, snapshot, reusable, nowMs })
  result.backupDir = backup.dir
  fault?.("backup-written")

  // 5. The new journal and the archive, to temp files.
  const passId = `${new Date(nowMs).toISOString().replace(/[-:.]/g, "").slice(0, 15)}Z-${randomUUID().slice(0, 8)}`
  const tempName = `events.jsonl.compacting-${passId}`
  const tempPath = path.join(/*turbopackIgnore: true*/ paths.rootDir, tempName)
  const archive = resolveCodevalancheAgentJournalArchivePaths(paths.rootDir, passId)
  const archiveTemp = `${archive.archivePath}.tmp`
  let committed = false
  let swappedHead: CodevalancheAgentDurableEventLogHead | null = null
  try {
    const rewrite = rewriteJournal({
      paths, tempPath, archiveTemp, passId, archive: archive.relative, eventCount, eventsBytes, auditBytes,
      eligibleLines, oldLedger, masker, fault,
    })
    result.archivedEvents = rewrite.archivedEvents
    result.maskedEvents = rewrite.maskedEvents
    result.archivedBytes = rewrite.archivedRawBytes
    const passes = [...(oldLedger?.passes ?? [])]
    if (rewrite.archiveIndex.records > 0) {
      passes.push({
        id: passId, createdAt: new Date(nowMs).toISOString(), archive: archive.relative,
        archiveSha256: rewrite.archiveIndex.sha256, archiveBytes: rewrite.archiveIndex.bytes, records: rewrite.archiveIndex.records,
      })
    }
    const ledger = signCodevalancheAgentDurableEventLogArchiveLedger({
      v: 1, logId: manifest.audit.logId, keyId: manifest.audit.keyId, lineCount: eventCount,
      rewrittenCount: rewrite.rewrittenCount, bitmap: encodeCodevalancheAgentArchiveLedgerBitmap(rewrite.bitmap),
      digest: rewrite.digest, passes,
    }, secret)
    const rewrittenHead = buildCodevalancheAgentDurableEventLogHead({
      paths, manifest, secret, eventCount, lastMac: snapshot.head.lastMac, eventsBytes: rewrite.bytes, auditBytes,
    })

    // 6. Verify before anything live changes.
    const verified = verifyRewrite({ paths, manifest, tempPath, nextHead: rewrittenHead, ledger, expectedRuns, expectedIdCounters, eventCount })
    if (rewrite.archiveIndex.records > 0) verifyArchive(archiveTemp, rewrite.archiveIndex)
    const auditPrefixHash = sha256OfFile(paths.auditPath, auditBytes)
    fault?.("verified")

    // 7. Preserve any committed appends, then swap under the writer locks
    // (ASTRA-12): other runs keep writing throughout; what they appended since
    // the snapshot is verified line by line and carried into the new journal
    // and the backup. A run this pass archives may not gain a line or a lease
    // (22 Oct 2026: a worker or lease that holds it stops the swap: run_held).
    fault?.("caught-up")
    let nextHead = rewrittenHead
    const refusal = withJournalLocks(paths, () => {
      const now = takeSnapshot(paths)
      if (fs.existsSync(/*turbopackIgnore: true*/ paths.transactionPath)) return "append_in_flight"
      const held = readCodevalancheAgentJournalHeldRunIds(paths.rootDir)
      if ([...planned.eligibleRunIds].some((runId) => held.has(runId))) return "run_held"
      if (now.version !== snapshot.version) {
        // Writers only append. Refuse any replacement or modification of the
        // prefix we planned against; accept a committed suffix under the locks.
        if (now.manifestRaw !== snapshot.manifestRaw || now.anchorRaw !== now.headRaw
          || now.head.eventCount < eventCount || now.head.eventsBytes < eventsBytes
          || now.head.auditBytes < auditBytes
          || readCodevalancheAgentDurableEventLogArchiveLedgerRaw(paths) !== oldLedgerRaw
          || sha256OfFile(paths.eventsPath, eventsBytes) !== readCodevalancheAgentJournalCompactionBackup(backup.dir).eventsSha256) return "journal_changed"
        // Authenticate the current generation before extending verified work.
        const currentHead = buildCodevalancheAgentDurableEventLogHead({ paths, manifest, secret,
          eventCount: now.head.eventCount, lastMac: now.head.lastMac,
          eventsBytes: now.head.eventsBytes, auditBytes: now.head.auditBytes })
        if (serializeCodevalancheAgentDurableEventLogHead(currentHead) !== now.headRaw
          || fileSizeOrZero(paths.eventsPath) !== now.head.eventsBytes
          || fileSizeOrZero(paths.auditPath) !== now.head.auditBytes
          || sha256OfFile(paths.auditPath, auditBytes) !== auditPrefixHash) return "journal_changed"
        if (now.head.eventsBytes - eventsBytes > 64 * 1024 * 1024
          || now.head.auditBytes - auditBytes > 64 * 1024 * 1024) return "suffix_too_large"
        const auditTail: Array<Record<string, unknown>> = []
        scanCodevalancheAgentDurableEventLogJsonl({ filePath: paths.auditPath,
          startBytes: auditBytes, maxBytes: now.head.auditBytes,
          visit: (line) => { auditTail.push(JSON.parse(line.text) as Record<string, unknown>) } })
        let previousMac = snapshot.head.lastMac
        let invalidTail = false
        let touchedEligible = false
        const tail = scanCodevalancheAgentDurableEventLogJsonl({
          filePath: paths.eventsPath, startBytes: eventsBytes, maxBytes: now.head.eventsBytes,
          visit: (line) => {
            if (invalidTail) return
            const event = JSON.parse(line.text) as CodevalancheAgentEvent
            if (planned.eligibleRunIds.has(event.runId)) touchedEligible = true
            const expected = buildCodevalancheAgentDurableEventAuditEntry({ paths, manifest, secret, event,
              line: eventCount + line.lineNumber, previousMac })!
            const actual = auditTail[line.lineNumber - 1]
            if (!actual || expected.eventHash !== hashCodevalancheAgentJournalArchiveLine(line.text)
              || Object.entries(expected).some(([key, value]) => actual[key] !== value)) {
              invalidTail = true
              return
            }
            previousMac = expected.mac
            recordCodevalancheAgentDurableEventLogIndexAppend({ index: verified.index, event,
              byteOffset: rewrite.bytes + line.byteOffset - eventsBytes, byteLength: line.byteLength,
              lastMac: previousMac, committedVersion: null,
              eventsBytes: rewrite.bytes + now.head.eventsBytes - eventsBytes, auditBytes: now.head.auditBytes })
          },
        })
        if (touchedEligible) return "eligible_run_changed"
        if (invalidTail || tail.lineCount !== now.head.eventCount - eventCount
          || auditTail.length !== tail.lineCount || previousMac !== now.head.lastMac) return "journal_changed"
        const handle = openScratchFileSync(/*turbopackIgnore: true*/ tempPath, "a")
        try {
          copyRange(paths.eventsPath, eventsBytes, now.head.eventsBytes, (chunk) => {
            rewrite.hash.update(chunk)
            let offset = 0
            while (offset < chunk.length) offset += writeToDescriptorSync(handle, chunk, offset, chunk.length - offset)
          })
          fs.fsyncSync(handle)
        } finally { fs.closeSync(handle) }
        rewrite.bytes += now.head.eventsBytes - eventsBytes
        result.caughtUpEvents = now.head.eventCount - eventCount
        rewrite.sha256 = rewrite.hash.copy().digest("hex")
        nextHead = buildCodevalancheAgentDurableEventLogHead({
          paths, manifest, secret, eventCount: now.head.eventCount, lastMac: now.head.lastMac,
          eventsBytes: rewrite.bytes, auditBytes: now.head.auditBytes,
        })
        verified.verification = { ...verified.verification, eventCount: now.head.eventCount,
          signedEventCount: now.head.eventCount, totalCount: now.head.eventCount, lastMac: previousMac }
        writeBackup({ paths, manifest, snapshot: now, nowMs, verifiedPrefixHash: backup.hash,
          reusable: { dir: backup.dir, backup: readCodevalancheAgentJournalCompactionBackup(backup.dir) } })
      }
      if (rewrite.archiveIndex.records > 0) {
        writeDurably(paths.rootDir, archive.indexPath, `${JSON.stringify(rewrite.archiveIndex)}\n`)
        renameWithRetry(paths.rootDir, archiveTemp, archive.archivePath)
      }
      swapCodevalancheAgentJournalUnderLocks({
        paths, manifest, secret,
        transaction: {
          kind: "compaction", passId, previousHead: now.headRaw,
          nextHead: serializeCodevalancheAgentDurableEventLogHead(nextHead),
          nextLedger: serializeCodevalancheAgentDurableEventLogArchiveLedger(ledger),
          tempEvents: tempName, eventsBytes: rewrite.bytes, eventsSha256: rewrite.sha256,
          backupDir: path.relative(paths.rootDir, backup.dir).split(path.sep).join("/"),
        },
        ...(fault ? { fault } : {}),
      })
      committed = true
      // The walk that verified the temp file indexed exactly these bytes: it
      // becomes the checkpoint, so neither this pass nor the app walks again.
      try {
        verified.index.eventsPath = paths.eventsPath
        verified.index.committedVersion = captureCodevalancheAgentDurableEventLogCacheVersion(paths)
        writeCodevalancheAgentDurableEventLogCheckpoint(paths, manifest, verified)
      } catch {
        // Derived state only: the next open walks once and writes it.
      }
      return null
    })
    if (refusal) return finish("aborted", refusal)
    swappedHead = nextHead
  } finally {
    if (!committed && !killed) {
      fs.rmSync(/*turbopackIgnore: true*/ tempPath, { force: true })
      fs.rmSync(/*turbopackIgnore: true*/ archiveTemp, { force: true })
    }
  }
  fault?.("swapped")

  // 8. The swap labelled the backup committed; the app opens on a fresh checkpoint.
  result.afterBytes = fileSizeOrZero(paths.eventsPath)
  result.archivePath = result.archivedEvents > 0 ? archive.archivePath : null
  result.archiveBytes = result.archivedEvents > 0 ? fileSizeOrZero(archive.archivePath) : null
  try {
    initializeCodevalancheAgentDurableEventLogAtPathsWithVerification(paths, {
      createdAt: new Date(nowMs).toISOString(),
      ...(input.auditKeyPath ? { auditKeyPath: input.auditKeyPath } : {}),
    })
  } catch {
    // Committed either way: without this checkpoint the app walks once on its next open.
  }
  // 9. #182: nothing but a failed swap could need the backup. Clean, it goes; not, it stays and says why.
  const unclean = swappedHead ? walkCodevalancheAgentJournalAfterSwap({ paths, manifest, committedHead: swappedHead }) : "swap_head_unknown"
  if (unclean === null && removeCodevalancheAgentJournalCompactionBackup(backup.dir)) {
    result.backupRemoved = true
    result.removedBackups += 1 + removeCommittedCodevalancheAgentJournalCompactionBackups(paths) // and the emptied folder
  } else if (unclean !== null) {
    labelCodevalancheAgentJournalCompactionBackup(paths.rootDir, backup.dir, { retained: `post_swap_walk_unclean:${unclean}` })
  }
  return recordState(paths, nowMs, finish("committed", "archived"))
}

function definedOnly(input: CodevalancheAgentJournalCompactionInput): Partial<typeof CODEVALANCHE_AGENT_JOURNAL_COMPACTION_DEFAULTS> {
  const picked: Record<string, number> = {}
  for (const key of ["retainMs", "thresholdBytes", "minArchivableBytes", "minArchivableFraction", "marginBytes"] as const) {
    if (typeof input[key] === "number") picked[key] = input[key] as number
  }
  return picked
}

function withJournalLocks<T>(paths: CodevalancheAgentDurableEventLogPaths, fn: () => T): T {
  const timeoutMs = resolveCodevalancheFileLockTimeoutMsForFiles([paths.eventsPath, paths.auditPath])
  return withCodevalancheFileLock({
    lockPath: path.join(/*turbopackIgnore: true*/ paths.rootDir, "initialize.lock"),
    onHeld: "codevalanche_agent_event_log_initialize_lock_held",
    timeoutMs,
    fn: () => withCodevalancheFileLock({
      lockPath: path.join(/*turbopackIgnore: true*/ paths.rootDir, "events.append.lock"),
      onHeld: "codevalanche_agent_event_log_append_lock_held",
      timeoutMs,
      fn,
    }),
  })
}

function takeSnapshot(paths: CodevalancheAgentDurableEventLogPaths): Snapshot {
  const committed = readCodevalancheAgentDurableEventLogCommittedArtifacts(paths)
  if (committed.head === null || committed.anchor === null) throw new Error("codevalanche_agent_journal_compaction_head_missing")
  return {
    head: JSON.parse(committed.head) as CodevalancheAgentDurableEventLogHead,
    headRaw: committed.head,
    anchorRaw: committed.anchor,
    version: committed.version,
    manifestRaw: fs.readFileSync(/*turbopackIgnore: true*/ paths.manifestPath, "utf8"),
  }
}

function estimateSavings(input: {
  paths: CodevalancheAgentDurableEventLogPaths
  eventsBytes: number
  eligibleLines: Uint8Array
  oldLedger: CodevalancheAgentDurableEventLogArchiveLedger | null
  masker: CodevalancheJournalSecretMasker
}): { savedBytes: number; archivedRawBytes: number; rewrittenLines: number } {
  const oldBits = input.oldLedger ? createCodevalancheAgentArchiveLedgerCheck(input.oldLedger) : null
  const lineContext = createCodevalancheAgentJournalCompactionLineContext()
  let savedBytes = 0
  let archivedRawBytes = 0
  let rewrittenLines = 0
  scanCodevalancheAgentDurableEventLogJsonl({
    filePath: input.paths.eventsPath,
    maxBytes: input.eventsBytes,
    visit: (line) => {
      if (!isCodevalancheAgentArchiveLedgerBitSet(input.eligibleLines, line.lineNumber)) return
      if (oldBits?.isRewritten(line.lineNumber)) return
      const plan = planCodevalancheAgentJournalCompactionLine(JSON.parse(line.text) as CodevalancheAgentEvent, input.masker, lineContext)
      if (plan.action === "keep") return
      rewrittenLines += 1
      savedBytes += Math.max(0, line.byteLength - Buffer.byteLength(JSON.stringify(plan.next), "utf8"))
      if (plan.archiveLine !== null) archivedRawBytes += line.byteLength
    },
  })
  return { savedBytes, archivedRawBytes, rewrittenLines }
}

/** The audit's original-line hash for lines 1..eventCount, 32 bytes each. */
function readAuditHashes(paths: CodevalancheAgentDurableEventLogPaths, eventCount: number, auditBytes: number): Buffer {
  const hashes = Buffer.alloc(eventCount * 32)
  scanCodevalancheAgentDurableEventLogJsonl({
    filePath: paths.auditPath,
    maxBytes: auditBytes,
    visit: (line) => {
      if (line.lineNumber > eventCount) return "stop"
      const entry = JSON.parse(line.text) as { line?: unknown; eventHash?: unknown }
      const match = typeof entry.eventHash === "string" ? /^sha256:([a-f0-9]{64})$/.exec(entry.eventHash) : null
      if (entry.line !== line.lineNumber || !match) throw new Error(`codevalanche_agent_journal_compaction_audit_unreadable:${line.lineNumber}`)
      hashes.write(match[1] as string, (line.lineNumber - 1) * 32, "hex")
    },
  })
  return hashes
}

function rewriteJournal(input: {
  paths: CodevalancheAgentDurableEventLogPaths
  tempPath: string
  archiveTemp: string
  passId: string
  archive: string
  eventCount: number
  eventsBytes: number
  auditBytes: number
  eligibleLines: Uint8Array
  oldLedger: CodevalancheAgentDurableEventLogArchiveLedger | null
  masker: CodevalancheJournalSecretMasker
  fault: CodevalancheAgentJournalCompactionInput["fault"]
}) {
  const auditHashes = readAuditHashes(input.paths, input.eventCount, input.auditBytes)
  const oldCheck: CodevalancheAgentArchiveLedgerCheck | null = input.oldLedger ? createCodevalancheAgentArchiveLedgerCheck(input.oldLedger) : null
  const bitmap = new Uint8Array(Math.ceil(input.eventCount / 8))
  const lineContext = createCodevalancheAgentJournalCompactionLineContext()
  const writer = createCodevalancheAgentJournalArchiveWriter({ rootDir: input.paths.rootDir, filePath: input.archiveTemp, passId: input.passId, archive: input.archive })
  const handle = (() => {
    try {
      return openScratchFileSync(/*turbopackIgnore: true*/ containedUnderJournalRoot(input.paths.rootDir, input.tempPath), "wx", 0o600)
    } catch (error) {
      writer.abort()
      throw error
    }
  })()
  const fileDigest = createHash("sha256")
  let pending: string[] = []
  let pendingChars = 0
  let bytes = 0
  let digest = CODEVALANCHE_AGENT_ARCHIVE_LEDGER_DIGEST_SEED
  let rewrittenCount = 0
  let archivedEvents = 0
  let maskedEvents = 0
  let archivedRawBytes = 0
  let lines = 0
  const flush = () => {
    if (pending.length === 0) return
    const chunk = Buffer.from(pending.join(""), "utf8")
    let offset = 0
    while (offset < chunk.length) offset += writeToDescriptorSync(handle, chunk, offset, chunk.length - offset)
    fileDigest.update(chunk)
    bytes += chunk.length
    pending = []
    pendingChars = 0
  }
  const emit = (text: string) => {
    pending.push(text, "\n")
    pendingChars += text.length + 1
    if (pendingChars >= WRITE_CHUNK_BYTES) flush()
  }
  let finished = false
  try {
    scanCodevalancheAgentDurableEventLogJsonl({
      filePath: input.paths.eventsPath,
      maxBytes: input.eventsBytes,
      visit: (line) => {
        const lineNumber = line.lineNumber
        if (lineNumber > input.eventCount) throw new Error("codevalanche_agent_journal_compaction_unsigned_line")
        lines = lineNumber
        if (lineNumber === Math.ceil(input.eventCount / 2)) input.fault?.("rewrite-midway")
        const originalHash = `sha256:${auditHashes.toString("hex", (lineNumber - 1) * 32, lineNumber * 32)}`
        const liveHash = hashCodevalancheAgentJournalArchiveLine(line.text)
        if (oldCheck?.isRewritten(lineNumber)) {
          // Rewritten by an earlier pass: carried as it is, still named by the ledger.
          oldCheck.fold(lineNumber, originalHash, liveHash)
          setCodevalancheAgentArchiveLedgerBit(bitmap, lineNumber)
          digest = foldCodevalancheAgentArchiveLedgerDigest(digest, lineNumber, originalHash, liveHash)
          rewrittenCount += 1
          emit(line.text)
          return
        }
        if (liveHash !== originalHash) throw new Error(`codevalanche_agent_journal_compaction_source_hash_mismatch:${lineNumber}`)
        if (!isCodevalancheAgentArchiveLedgerBitSet(input.eligibleLines, lineNumber)) {
          emit(line.text)
          return
        }
        const event = JSON.parse(line.text) as CodevalancheAgentEvent
        const plan = planCodevalancheAgentJournalCompactionLine(event, input.masker, lineContext)
        if (plan.action === "keep") {
          emit(line.text)
          return
        }
        const nextText = JSON.stringify(plan.next)
        if (plan.archiveLine !== null) {
          writer.add({ lineNumber, runId: event.runId, seq: event.seq, originalHash, masked: plan.masked, line: plan.archiveLine })
          archivedEvents += 1
          archivedRawBytes += line.byteLength
        }
        if (plan.masked) maskedEvents += 1
        setCodevalancheAgentArchiveLedgerBit(bitmap, lineNumber)
        digest = foldCodevalancheAgentArchiveLedgerDigest(digest, lineNumber, originalHash, hashCodevalancheAgentJournalArchiveLine(nextText))
        rewrittenCount += 1
        emit(nextText)
      },
    })
    if (lines !== input.eventCount) throw new Error(`codevalanche_agent_journal_compaction_line_count:${input.eventCount}:${lines}`)
    const oldFailure = oldCheck ? oldCheck.finish(input.eventCount) : null
    if (oldFailure) throw new Error(oldFailure)
    flush()
    fs.fsyncSync(handle)
    finished = true
  } finally {
    fs.closeSync(handle)
    if (!finished) {
      writer.abort()
      fs.rmSync(/*turbopackIgnore: true*/ input.tempPath, { force: true })
    }
  }
  const archiveIndex = writer.finish()
  if (archiveIndex.records === 0) fs.rmSync(/*turbopackIgnore: true*/ input.archiveTemp, { force: true })
  return { bitmap, digest, rewrittenCount, archivedEvents, maskedEvents, archivedRawBytes, bytes, hash: fileDigest, sha256: fileDigest.copy().digest("hex"), archiveIndex }
}

function verifyRewrite(input: {
  paths: CodevalancheAgentDurableEventLogPaths
  manifest: CodevalancheAgentDurableEventLogManifest
  tempPath: string
  nextHead: CodevalancheAgentDurableEventLogHead
  ledger: CodevalancheAgentDurableEventLogArchiveLedger
  expectedRuns: Map<string, number>
  expectedIdCounters: Map<string, number>
  eventCount: number
}): { verification: CodevalancheAgentDurableEventAuditVerification; index: CodevalancheAgentDurableEventLogIndex } {
  const walked = verifyCodevalancheAgentDurableEventLogAuditStreaming({
    paths: { ...input.paths, eventsPath: input.tempPath },
    manifest: input.manifest,
    buildIndex: true,
    committedPrefix: input.nextHead,
    archiveLedger: input.ledger,
  })
  if (!walked.verification.verified || walked.verification.state !== "clean" || !walked.index) {
    throw new Error(`codevalanche_agent_journal_compaction_unverified:${walked.verification.reason ?? walked.verification.state}`)
  }
  if (walked.index.totalEventCount !== input.eventCount) throw new Error("codevalanche_agent_journal_compaction_event_count_changed")
  // The rebuilt index must describe exactly the same runs with the same number of events.
  if (walked.index.summaries.size !== input.expectedRuns.size) throw new Error("codevalanche_agent_journal_compaction_run_set_changed")
  for (const summary of walked.index.summaries.values()) {
    if (input.expectedRuns.get(summary.runId) !== summary.eventCount) throw new Error(`codevalanche_agent_journal_compaction_run_changed:${summary.runId}`)
  }
  // The id allocator reads its counters from this walk: none may go down.
  for (const [prefix, highest] of input.expectedIdCounters) {
    if ((walked.index.idCounters.get(prefix) ?? 0) < highest) throw new Error(`codevalanche_agent_journal_compaction_id_counter_lowered:${prefix}`)
  }
  return { verification: walked.verification, index: walked.index }
}

function verifyArchive(archivePath: string, index: CodevalancheAgentJournalArchiveIndex): void {
  if (sha256OfFile(archivePath, index.bytes) !== index.sha256 || fileSizeOrZero(archivePath) !== index.bytes) {
    throw new Error("codevalanche_agent_journal_compaction_archive_unreadable")
  }
  let records = 0
  for (const member of index.members) {
    for (const record of readCodevalancheAgentJournalArchiveMember(archivePath, member)) {
      if (!record.masked && hashCodevalancheAgentJournalArchiveLine(record.line) !== record.originalHash) {
        throw new Error(`codevalanche_agent_journal_compaction_archive_record_mismatch:${record.lineNumber}`)
      }
      records += 1
    }
  }
  if (records !== index.records) throw new Error("codevalanche_agent_journal_compaction_archive_count_mismatch")
}

type ReusableBackup = { dir: string; backup: CodevalancheAgentJournalCompactionBackup }

/**
 * A backup an earlier attempt made but never used (it aborted because a run
 * started) is reused rather than copied again, when its bytes are still exactly
 * the start of the live journal: the journal only grew since, so the copy is
 * extended with the new bytes. A prepared backup is never removed (#182).
 */
function findReusableBackup(paths: CodevalancheAgentDurableEventLogPaths, manifest: CodevalancheAgentDurableEventLogManifest, snapshot: Snapshot): ReusableBackup | null {
  const root = path.join(/*turbopackIgnore: true*/ paths.rootDir, BACKUPS_DIR)
  let names: string[] = []
  try { names = fs.readdirSync(/*turbopackIgnore: true*/ root).sort().reverse() } catch { return null }
  for (const name of names) {
    const dir = path.join(/*turbopackIgnore: true*/ root, name)
    try {
      const backup = readCodevalancheAgentJournalCompactionBackup(dir)
      if (backup.state !== "prepared" || backup.logId !== manifest.audit?.logId) continue
      if (backup.eventsBytes > snapshot.head.eventsBytes || backup.eventCount > snapshot.head.eventCount) continue
      if (fileSizeOrZero(path.join(/*turbopackIgnore: true*/ dir, "events.jsonl")) !== backup.eventsBytes) continue
      if (sha256OfFile(paths.eventsPath, backup.eventsBytes) !== backup.eventsSha256) continue
      if (sha256OfFile(path.join(/*turbopackIgnore: true*/ dir, "events.jsonl"), backup.eventsBytes) !== backup.eventsSha256) continue
      return { dir, backup }
    } catch {
      continue
    }
  }
  return null
}

function writeBackup(input: {
  paths: CodevalancheAgentDurableEventLogPaths
  manifest: CodevalancheAgentDurableEventLogManifest
  snapshot: Snapshot
  reusable: ReusableBackup | null
  nowMs: number
  verifiedPrefixHash?: ReturnType<typeof createHash>
}): { dir: string; hash: ReturnType<typeof createHash> } {
  const stamp = new Date(input.nowMs).toISOString().replace(/[-:.]/g, "").slice(0, 15)
  const dir = input.reusable?.dir ?? path.join(/*turbopackIgnore: true*/ input.paths.rootDir, BACKUPS_DIR, `journal-${stamp}Z-${randomUUID().slice(0, 8)}`)
  const eventsCopy = path.join(/*turbopackIgnore: true*/ dir, "events.jsonl")
  const from = input.reusable ? input.reusable.backup.eventsBytes : 0
  const backupPath = containedUnderJournalRoot(input.paths.rootDir, eventsCopy, true)
  const handle = input.reusable ? openExistingForWriteSync(/*turbopackIgnore: true*/ backupPath, "r+") : createExclusiveHandleSync(/*turbopackIgnore: true*/ backupPath, 0o600)
  try {
    let position = from
    // The live journal's bytes [from, eventsBytes): the committed prefix, which
    // no writer changes (appends only add after the committed head).
    copyRange(input.paths.eventsPath, from, input.snapshot.head.eventsBytes, (chunk) => {
      let offset = 0
      while (offset < chunk.length) offset += writeToDescriptorSync(handle, chunk, offset, chunk.length - offset, position + offset)
      position += chunk.length
    })
    truncateDescriptorSync(handle, input.snapshot.head.eventsBytes)
    fs.fsyncSync(handle)
  } finally {
    fs.closeSync(handle)
  }
  // Verified by reading the copy back, against the live bytes it copied.
  const copiedHash = input.verifiedPrefixHash?.copy() ?? createHash("sha256")
  const liveHash = input.verifiedPrefixHash?.copy() ?? createHash("sha256")
  const verifyFrom = input.verifiedPrefixHash ? from : 0
  copyRange(eventsCopy, verifyFrom, input.snapshot.head.eventsBytes, (chunk) => { copiedHash.update(chunk) })
  copyRange(input.paths.eventsPath, verifyFrom, input.snapshot.head.eventsBytes, (chunk) => { liveHash.update(chunk) })
  const copied = copiedHash.copy().digest("hex")
  if (copied !== liveHash.digest("hex")) {
    throw new Error("codevalanche_agent_journal_compaction_backup_mismatch")
  }
  const root = input.paths.rootDir
  writeDurably(root, path.join(/*turbopackIgnore: true*/ dir, "events.head.json"), input.snapshot.headRaw)
  writeDurably(root, path.join(/*turbopackIgnore: true*/ dir, "anchor.head.json"), input.snapshot.anchorRaw)
  writeDurably(root, path.join(/*turbopackIgnore: true*/ dir, "manifest.json"), fs.readFileSync(/*turbopackIgnore: true*/ input.paths.manifestPath, "utf8"))
  const ledgerRaw = readCodevalancheAgentDurableEventLogArchiveLedgerRaw(input.paths)
  if (ledgerRaw !== null) writeDurably(root, path.join(/*turbopackIgnore: true*/ dir, "events.archive-ledger.json"), ledgerRaw)
  else fs.rmSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ dir, "events.archive-ledger.json"), { force: true })
  const now = new Date(input.nowMs).toISOString()
  const backup: CodevalancheAgentJournalCompactionBackup = {
    format: "codevalanche.journal-compaction-backup.v1",
    state: "prepared",
    createdAt: input.reusable?.backup.createdAt ?? now,
    updatedAt: now,
    logId: input.manifest.audit?.logId ?? "",
    eventCount: input.snapshot.head.eventCount,
    eventsBytes: input.snapshot.head.eventsBytes,
    eventsSha256: copied,
    auditBytes: input.snapshot.head.auditBytes,
    anchorPath: input.paths.anchorPath,
    hadLedger: ledgerRaw !== null,
    restore: "Before the compaction this folder names, the journal was: events.jsonl here (the first eventsBytes bytes), events.head.json here, and the anchor (anchor.head.json here, at anchorPath). events.audit.jsonl was never changed. Lines added after the compaction are kept by restoreCodevalancheAgentJournalFromBackupUnderLocks.",
  }
  writeDurably(root, path.join(/*turbopackIgnore: true*/ dir, CODEVALANCHE_AGENT_JOURNAL_BACKUP_MANIFEST), `${JSON.stringify(backup, null, 2)}\n`)
  return { dir, hash: copiedHash }
}

function copyRange(filePath: string, start: number, end: number, sink: (chunk: Buffer) => void): void {
  if (end <= start) return
  if (start === 0) {
    copyPrefix(filePath, end, sink)
    return
  }
  const handle = fs.openSync(/*turbopackIgnore: true*/ filePath, "r")
  const buffer = Buffer.allocUnsafe(1024 * 1024)
  try {
    let position = start
    while (position < end) {
      const got = fs.readSync(handle, buffer, 0, Math.min(buffer.length, end - position), position)
      if (got === 0) throw new Error("codevalanche_agent_journal_prefix_truncated")
      sink(Buffer.from(buffer.subarray(0, got)))
      position += got
    }
  } finally {
    fs.closeSync(handle)
  }
}

type PacingState = { format: "codevalanche.journal-compaction-state.v1"; checkedAtMs: number; eventsBytes: number; outcome: string; reason: string }

function readState(paths: CodevalancheAgentDurableEventLogPaths): PacingState | null {
  try {
    const state = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ paths.rootDir, STATE_FILE), "utf8")) as PacingState
    return state.format === "codevalanche.journal-compaction-state.v1" && Number.isFinite(state.checkedAtMs) && Number.isFinite(state.eventsBytes) ? state : null
  } catch {
    return null
  }
}

function recordState(paths: CodevalancheAgentDurableEventLogPaths, nowMs: number, result: CodevalancheAgentJournalCompactionResult): CodevalancheAgentJournalCompactionResult {
  try {
    const state: PacingState = {
      format: "codevalanche.journal-compaction-state.v1", checkedAtMs: nowMs,
      eventsBytes: result.afterBytes ?? result.beforeBytes, outcome: result.outcome, reason: result.reason,
    }
    writeDurably(paths.rootDir, path.join(/*turbopackIgnore: true*/ paths.rootDir, STATE_FILE), `${JSON.stringify(state)}\n`)
  } catch {
    // Pacing only: the next check may simply come sooner.
  }
  return result
}

function readVolumeFreeBytes(directory: string): number | null {
  try {
    const stats = fs.statfsSync(/*turbopackIgnore: true*/ directory)
    return Number(stats.bavail) * Number(stats.bsize)
  } catch {
    return null
  }
}
