import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { createExclusiveFileSync, moveEntrySync, openScratchFileSync, writeToDescriptorSync } from "../../desktop/bridge/durable-file-io.mjs"

import {
  buildCodevalancheAgentDurableEventLogHead,
  readCodevalancheAgentDurableEventLogAuditSecret,
  serializeCodevalancheAgentDurableEventLogHead,
  writeCodevalancheAgentDurableEventLogHeadAtomic,
} from "./codevalancheAgentDurableEventLogAudit.ts"
import { resolveCodevalancheAgentDurableEventLogArchiveLedgerPath } from "./codevalancheAgentDurableEventLogCacheVersion.ts"
import { reportCodevalancheAgentDurableEventLogIssue } from "./codevalancheAgentDurableEventLogDiagnostics.ts"
import { verifyCodevalancheAgentDurableEventLogAuditStreaming } from "./codevalancheAgentDurableEventLogIndex.ts"
import { scanCodevalancheAgentDurableEventLogJsonl } from "./codevalancheAgentDurableEventLogScan.ts"
import { isCodevalancheFileLockHeldError, withCodevalancheFileLock } from "./codevalancheFileLock.ts"
import { prepareContainedWriteUnderRootSync } from "../codevalanche/workspace/workspaceStoreFileTree.ts"
import type {
  CodevalancheAgentDurableEventLogHead,
  CodevalancheAgentDurableEventLogManifest,
  CodevalancheAgentDurableEventLogPaths,
} from "./codevalancheAgentDurableEventLog.ts"

/**
 * A (owner, 12 Oct 2026): the one way a rewritten `events.jsonl` replaces the
 * live one -- an archive compaction, or a restore from its backup -- and the
 * boot-time recovery that finishes or undoes a swap a crash interrupted.
 *
 * THE SWAP, in order, all under `initialize.lock` + `events.append.lock`:
 *   1. `events.compaction.json` is written and fsynced: the previous and next
 *      head, the next ledger (or none), the temp file, its size and sha256,
 *      signed with the journal's audit key;
 *   2. the temp file is renamed over `events.jsonl` (one atomic rename);
 *   3. the ledger is written (or removed), then the head, then the anchor, and
 *      a compaction's backup is labelled committed (#182);
 *   4. the transaction file is removed.
 * The audit file is never touched.
 *
 * RECOVERY (`initializeLocked`, before anything else reads the journal): a
 * transaction file that does not verify was never acted on (step 2 only
 * follows its fsync), so it is set aside and its temp file removed. A verified
 * one whose temp file still exists was interrupted before step 2: the live
 * journal is the old one, untouched, and the temp file goes. Otherwise the
 * rename happened: steps 3-4 are replayed (they are idempotent) and the result
 * is walked in full; if that walk does not come out clean, the journal is put
 * back from the backup the compaction made first. So a kill at any instant
 * leaves the old journal or the new one -- never a mix -- and the next boot
 * says which.
 */

export const CODEVALANCHE_AGENT_JOURNAL_COMPACTION_TRANSACTION_FILE = "events.compaction.json"
const MAC_DOMAIN = "codevalanche-agent-durable-event-log-compaction-transaction-v1"

export type CodevalancheAgentJournalSwapTransaction = {
  v: 1
  kind: "compaction" | "restore"
  passId: string
  /** Raw `events.head.json` before the swap. */
  previousHead: string
  /** Raw head (and anchor) after the swap. */
  nextHead: string
  /** Raw ledger after the swap; null removes the ledger (a restore). */
  nextLedger: string | null
  /** Temp file name in the journal root. */
  tempEvents: string
  eventsBytes: number
  eventsSha256: string
  /** Relative to the journal root; the pre-swap copy a failed recovery restores. */
  backupDir: string | null
  mac: string
}

function resolveCodevalancheAgentJournalSwapTransactionPath(paths: Pick<CodevalancheAgentDurableEventLogPaths, "rootDir">): string {
  return path.join(/*turbopackIgnore: true*/ paths.rootDir, CODEVALANCHE_AGENT_JOURNAL_COMPACTION_TRANSACTION_FILE)
}

export type CodevalancheAgentJournalSwapFault = (step: "transaction-written" | "events-renamed" | "ledger-written" | "head-written") => void

/**
 * Performs the swap. The caller holds both journal locks, has verified the temp
 * file against `nextHead` and `nextLedger`, and has checked the live journal is
 * still exactly `previousHead`. `fault` is a test seam that simulates a kill.
 */
export function swapCodevalancheAgentJournalUnderLocks(input: {
  paths: CodevalancheAgentDurableEventLogPaths
  manifest: CodevalancheAgentDurableEventLogManifest
  secret: string
  transaction: Omit<CodevalancheAgentJournalSwapTransaction, "v" | "mac">
  fault?: CodevalancheAgentJournalSwapFault
}): void {
  const unsigned = { v: 1 as const, ...input.transaction }
  const transaction: CodevalancheAgentJournalSwapTransaction = { ...unsigned, mac: macOf(unsigned, input.secret) }
  const transactionPath = resolveCodevalancheAgentJournalSwapTransactionPath(input.paths)
  if (fs.existsSync(/*turbopackIgnore: true*/ transactionPath)) throw new Error("codevalanche_agent_event_log_swap_already_pending")
  // A fault is a simulated kill: nothing below may clean up after it, exactly
  // as nothing would after a real one. Only a real error is handled in place.
  let killed = false
  const fault: CodevalancheAgentJournalSwapFault | undefined = input.fault
    ? (step) => { try { input.fault?.(step) } catch (error) { killed = true; throw error } }
    : undefined
  writeDurably(input.paths.rootDir, transactionPath, `${JSON.stringify(transaction, null, 2)}\n`)
  fault?.("transaction-written")
  try {
    renameWithRetry(input.paths.rootDir, path.join(/*turbopackIgnore: true*/ input.paths.rootDir, transaction.tempEvents), input.paths.eventsPath)
  } catch (error) {
    // The rename is atomic: it failed, so the live journal is the old one.
    fs.rmSync(/*turbopackIgnore: true*/ transactionPath, { force: true })
    throw error
  }
  try {
    fault?.("events-renamed")
    finishSwap(input.paths, transaction, fault)
  } catch (error) {
    // The new journal is in place but its head may not be: finish (or undo)
    // now, under the locks still held, rather than leave it to the next open.
    if (!killed) recoverCodevalancheAgentJournalSwapIfPresent({ paths: input.paths, manifest: input.manifest })
    throw error
  }
}

/** Steps 3-4. Idempotent: recovery replays them after a kill. */
function finishSwap(paths: CodevalancheAgentDurableEventLogPaths, transaction: CodevalancheAgentJournalSwapTransaction, fault?: CodevalancheAgentJournalSwapFault): void {
  const ledgerPath = resolveCodevalancheAgentDurableEventLogArchiveLedgerPath(paths)
  if (transaction.nextLedger === null) fs.rmSync(/*turbopackIgnore: true*/ ledgerPath, { force: true })
  else writeDurably(paths.rootDir, ledgerPath, transaction.nextLedger)
  fault?.("ledger-written")
  writeCodevalancheAgentDurableEventLogHeadAtomic(paths.headPath, transaction.nextHead)
  writeCodevalancheAgentDurableEventLogHeadAtomic(paths.anchorPath, transaction.nextHead)
  fault?.("head-written")
  // #182: from here the backup is the journal before a swap that happened. It
  // says so while the transaction still names it, so no kill can leave the
  // backup of a finished swap labelled "prepared" with nothing pointing at it.
  if (transaction.kind === "compaction" && transaction.backupDir) {
    labelCodevalancheAgentJournalCompactionBackup(paths.rootDir, path.join(/*turbopackIgnore: true*/ paths.rootDir, transaction.backupDir), { state: "committed" })
  }
  fs.rmSync(/*turbopackIgnore: true*/ resolveCodevalancheAgentJournalSwapTransactionPath(paths), { force: true })
}

export type CodevalancheAgentJournalSwapRecovery =
  | { outcome: "none" }
  | { outcome: "discarded-unverified" | "rolled-back" | "rolled-forward" | "restored-from-backup"; passId: string | null }

/**
 * Called by `initializeLocked` with both locks held, before the append
 * transaction's own recovery. Throws only when neither the new journal nor the
 * backup verifies -- the same refusal a corrupt journal gets today.
 */
export function recoverCodevalancheAgentJournalSwapIfPresent(input: {
  paths: CodevalancheAgentDurableEventLogPaths
  manifest: CodevalancheAgentDurableEventLogManifest
}): CodevalancheAgentJournalSwapRecovery {
  const transactionPath = resolveCodevalancheAgentJournalSwapTransactionPath(input.paths)
  if (!fs.existsSync(/*turbopackIgnore: true*/ transactionPath)) return { outcome: "none" }
  const audit = input.manifest.audit
  if (!audit) return { outcome: "none" }
  const secret = readCodevalancheAgentDurableEventLogAuditSecret(input.paths, input.manifest, audit.keyId)
  const transaction = readTransaction(transactionPath, secret)
  if (!transaction) {
    // Never acted on: the rename only follows this file's fsync. Kept aside for
    // inspection; any temp journal next to it is an unfinished attempt.
    renameWithRetry(input.paths.rootDir, transactionPath, `${transactionPath}.unverified-${Date.now()}`)
    removeTempJournals(input.paths)
    report(input.paths, "compaction_transaction_unverified", "discarded")
    return { outcome: "discarded-unverified", passId: null }
  }
  const tempPath = path.join(/*turbopackIgnore: true*/ input.paths.rootDir, transaction.tempEvents)
  if (fs.existsSync(/*turbopackIgnore: true*/ tempPath)) {
    fs.rmSync(/*turbopackIgnore: true*/ tempPath, { force: true })
    fs.rmSync(/*turbopackIgnore: true*/ transactionPath, { force: true })
    report(input.paths, "compaction_rolled_back", transaction.passId)
    return { outcome: "rolled-back", passId: transaction.passId }
  }
  finishSwap(input.paths, transaction)
  const walked = verifyCodevalancheAgentDurableEventLogAuditStreaming({ paths: input.paths, manifest: input.manifest })
  if (walked.verification.verified && walked.verification.state === "clean") {
    report(input.paths, "compaction_rolled_forward", transaction.passId)
    return { outcome: "rolled-forward", passId: transaction.passId }
  }
  if (!transaction.backupDir) throw new Error(`codevalanche_agent_event_log_swap_recovery_unverified:${walked.verification.reason ?? "unknown"}`)
  restoreCodevalancheAgentJournalFromBackupUnderLocks({
    paths: input.paths, manifest: input.manifest, secret, backupDir: path.join(/*turbopackIgnore: true*/ input.paths.rootDir, transaction.backupDir),
  })
  report(input.paths, "compaction_restored_from_backup", transaction.passId)
  return { outcome: "restored-from-backup", passId: transaction.passId }
}

export type CodevalancheAgentJournalCompactionBackup = {
  format: "codevalanche.journal-compaction-backup.v1"
  /** "prepared" until the swap of the compaction that made it; "committed" from then on. */
  state: "prepared" | "committed"
  createdAt: string
  updatedAt: string
  logId: string
  /** Lines and bytes of `events.jsonl` the copy holds, and the copy's sha256. */
  eventCount: number
  eventsBytes: number
  eventsSha256: string
  auditBytes: number
  /** Where the anchor lives; the copy is `anchor.head.json` here. */
  anchorPath: string
  hadLedger: boolean
  /** #182: why the app keeps a committed backup it would otherwise remove (the walk after its swap was not clean). */
  retained?: string
  restore: string
}

export const CODEVALANCHE_AGENT_JOURNAL_BACKUP_MANIFEST = "backup.json"
export const CODEVALANCHE_AGENT_JOURNAL_BACKUPS_DIR = "backups"
/** One compaction per journal at a time, whichever process asks; backups are removed only under it too. */
export const CODEVALANCHE_AGENT_JOURNAL_COMPACTION_LOCK = "compaction.lock"

export function readCodevalancheAgentJournalCompactionBackup(backupDir: string): CodevalancheAgentJournalCompactionBackup {
  const backup = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ backupDir, CODEVALANCHE_AGENT_JOURNAL_BACKUP_MANIFEST), "utf8")) as CodevalancheAgentJournalCompactionBackup
  if (backup.format !== "codevalanche.journal-compaction-backup.v1") throw new Error("codevalanche_agent_journal_backup_format_unknown")
  return backup
}

export function labelCodevalancheAgentJournalCompactionBackup(
  rootDir: string,
  backupDir: string,
  label: Partial<Pick<CodevalancheAgentJournalCompactionBackup, "state" | "retained">>,
): void {
  try {
    const backup = readCodevalancheAgentJournalCompactionBackup(backupDir)
    writeDurably(rootDir, path.join(/*turbopackIgnore: true*/ backupDir, CODEVALANCHE_AGENT_JOURNAL_BACKUP_MANIFEST),
      `${JSON.stringify({ ...backup, ...label, updatedAt: new Date().toISOString() }, null, 2)}\n`)
  } catch {
    // The backup itself is complete; only its label could not be updated.
  }
}

/**
 * #182 (13 Oct 2026): A BACKUP LIVES AS LONG AS CRASH RECOVERY MAY NEED IT.
 *
 * A backup is a full copy of the journal before a compaction -- with the
 * secrets that pass masked still in it -- and the only reader the app has for
 * it is recovery, through the swap transaction that names it. So once its swap
 * finished (the label says committed) and no transaction is pending, it goes.
 * Never removed: anything while a swap transaction is pending; a prepared
 * backup (the next pass reuses it); a folder without its label; one kept for a
 * reason (`retained`); one holding anything a backup never holds; anything
 * reached through a link. The caller holds `compaction.lock`: a swap
 * transaction is only ever written under it (a restore only while one is
 * pending), so none can appear while this runs.
 */
export function removeCommittedCodevalancheAgentJournalCompactionBackups(paths: Pick<CodevalancheAgentDurableEventLogPaths, "rootDir">): number {
  if (fs.existsSync(/*turbopackIgnore: true*/ resolveCodevalancheAgentJournalSwapTransactionPath(paths))) return 0
  const root = path.join(/*turbopackIgnore: true*/ paths.rootDir, CODEVALANCHE_AGENT_JOURNAL_BACKUPS_DIR)
  let names: string[] = []
  try {
    if (fs.lstatSync(/*turbopackIgnore: true*/ root).isSymbolicLink()) return 0
    names = fs.readdirSync(/*turbopackIgnore: true*/ root)
  } catch {
    return 0
  }
  let removed = 0
  for (const name of names) {
    const dir = path.join(/*turbopackIgnore: true*/ root, name)
    let backup: CodevalancheAgentJournalCompactionBackup
    try {
      backup = readCodevalancheAgentJournalCompactionBackup(dir)
    } catch {
      // Unlabelled: kept -- unless it is the empty folder of a removal interrupted after its label went.
      try { if (!fs.lstatSync(/*turbopackIgnore: true*/ dir).isSymbolicLink() && fs.readdirSync(/*turbopackIgnore: true*/ dir).length === 0) fs.rmdirSync(/*turbopackIgnore: true*/ dir) } catch { /* kept */ }
      continue
    }
    if (backup.state === "committed" && !backup.retained && removeCodevalancheAgentJournalCompactionBackup(dir)) removed += 1
  }
  try { fs.rmdirSync(/*turbopackIgnore: true*/ root) } catch { /* not empty: what is left is kept */ }
  return removed
}

/** What `writeBackup` puts in a backup folder; `writeDurably` names its temp files after them. */
const BACKUP_FILES = new Set(["events.jsonl", "events.head.json", "anchor.head.json", "manifest.json", "events.archive-ledger.json", CODEVALANCHE_AGENT_JOURNAL_BACKUP_MANIFEST])

/**
 * One backup folder, the copy first and its label last: a kill midway leaves a
 * labelled folder the next cleanup finishes. False, and nothing removed, for a
 * link or a folder holding anything else; false too when a file is held open
 * (the label stays, so the next cleanup tries again).
 */
export function removeCodevalancheAgentJournalCompactionBackup(dir: string): boolean {
  try {
    const stat = fs.lstatSync(/*turbopackIgnore: true*/ dir)
    if (stat.isSymbolicLink() || !stat.isDirectory()) return false
    const names = fs.readdirSync(/*turbopackIgnore: true*/ dir)
    for (const name of names) {
      if (!BACKUP_FILES.has(name.replace(/\.\d+\.[0-9a-f-]{36}\.tmp$/u, ""))) return false
      if (!fs.lstatSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ dir, name)).isFile()) return false
    }
    const labelLast = [...names.filter((name) => name !== CODEVALANCHE_AGENT_JOURNAL_BACKUP_MANIFEST), ...names.filter((name) => name === CODEVALANCHE_AGENT_JOURNAL_BACKUP_MANIFEST)]
    for (const name of labelLast) fs.rmSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ dir, name), { force: true })
    fs.rmdirSync(/*turbopackIgnore: true*/ dir)
    return true
  } catch {
    return false
  }
}

/**
 * The cleanup a start runs (the journal worker, after its open recovered and
 * verified the journal): a kill between a swap and its pass's own cleanup left
 * a committed backup nothing references. Skipped while a compaction runs -- it
 * cleans up itself -- and free when there is no `backups` folder.
 */
export function retireCodevalancheAgentJournalCompactionBackups(input: { rootDir: string }): number {
  if (!fs.existsSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ input.rootDir, CODEVALANCHE_AGENT_JOURNAL_BACKUPS_DIR))) return 0
  try {
    return withCodevalancheFileLock({
      lockPath: path.join(/*turbopackIgnore: true*/ input.rootDir, CODEVALANCHE_AGENT_JOURNAL_COMPACTION_LOCK),
      onHeld: "codevalanche_agent_journal_compaction_lock_held",
      timeoutMs: 250,
      fn: () => removeCommittedCodevalancheAgentJournalCompactionBackups({ rootDir: input.rootDir }),
    })
  } catch (error) {
    if (isCodevalancheFileLockHeldError(error)) return 0
    throw error
  }
}

/**
 * #182: the walk after a swap, of the journal as it now lies on disk, up to the
 * head the swap committed (lines appended since are not its business). Null
 * when it is clean; otherwise why not.
 */
export function walkCodevalancheAgentJournalAfterSwap(input: {
  paths: CodevalancheAgentDurableEventLogPaths
  manifest: CodevalancheAgentDurableEventLogManifest
  committedHead: CodevalancheAgentDurableEventLogHead
}): string | null {
  try {
    const walked = verifyCodevalancheAgentDurableEventLogAuditStreaming({ paths: input.paths, manifest: input.manifest, committedPrefix: input.committedHead })
    return walked.verification.verified && walked.verification.state === "clean" ? null : String(walked.verification.reason ?? walked.verification.state)
  } catch (error) {
    return error instanceof Error ? error.message.slice(0, 120) : "unknown"
  }
}

/**
 * Puts the pre-compaction journal back: the backup's copy of `events.jsonl`,
 * followed verbatim by every line the live journal gained after the backup was
 * taken (those were never rewritten), with the ledger removed and the head
 * re-signed for the restored size. The audit file is unchanged -- it always
 * described the original lines -- so the restored journal verifies as if the
 * compaction had never happened. Caller holds both journal locks.
 */
export function restoreCodevalancheAgentJournalFromBackupUnderLocks(input: {
  paths: CodevalancheAgentDurableEventLogPaths
  manifest: CodevalancheAgentDurableEventLogManifest
  secret: string
  backupDir: string
}): void {
  const audit = input.manifest.audit
  if (!audit) throw new Error("codevalanche_agent_journal_restore_requires_signed_journal")
  const backup = readCodevalancheAgentJournalCompactionBackup(input.backupDir)
  if (backup.logId !== audit.logId) throw new Error("codevalanche_agent_journal_restore_log_mismatch")
  const backupEvents = path.join(/*turbopackIgnore: true*/ input.backupDir, "events.jsonl")
  if (sha256OfFile(backupEvents, backup.eventsBytes) !== backup.eventsSha256) throw new Error("codevalanche_agent_journal_restore_backup_corrupt")
  const current = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ input.paths.headPath, "utf8")) as CodevalancheAgentDurableEventLogHead
  const tempName = `events.jsonl.restoring-${randomUUID()}`
  const tempPath = containedUnderJournalRoot(input.paths.rootDir, path.join(/*turbopackIgnore: true*/ input.paths.rootDir, tempName))
  const handle = openScratchFileSync(/*turbopackIgnore: true*/ tempPath, "wx", 0o600)
  const digest = createHash("sha256")
  let written = 0
  try {
    const write = (bytes: Buffer) => {
      let offset = 0
      while (offset < bytes.length) offset += writeToDescriptorSync(handle, bytes, offset, bytes.length - offset)
      digest.update(bytes)
      written += bytes.length
    }
    copyPrefix(backupEvents, backup.eventsBytes, write)
    // The lines after the backup's last one, from the live (rewritten) journal.
    scanCodevalancheAgentDurableEventLogJsonl({
      filePath: input.paths.eventsPath,
      maxBytes: current.eventsBytes,
      visit: (line) => {
        if (line.lineNumber > backup.eventCount) write(Buffer.from(`${line.text}\n`, "utf8"))
      },
    })
    fs.fsyncSync(handle)
  } finally {
    fs.closeSync(handle)
  }
  const head = buildCodevalancheAgentDurableEventLogHead({
    paths: input.paths, manifest: input.manifest, secret: input.secret,
    eventCount: current.eventCount, lastMac: current.lastMac, eventsBytes: written, auditBytes: current.auditBytes,
  })
  const verified = verifyCodevalancheAgentDurableEventLogAuditStreaming({
    paths: { ...input.paths, eventsPath: tempPath }, manifest: input.manifest, committedPrefix: head, archiveLedger: null,
  })
  if (!verified.verification.verified || verified.verification.state !== "clean") {
    fs.rmSync(/*turbopackIgnore: true*/ tempPath, { force: true })
    throw new Error(`codevalanche_agent_journal_restore_unverified:${verified.verification.reason ?? "unknown"}`)
  }
  swapCodevalancheAgentJournalUnderLocks({
    paths: input.paths,
    manifest: input.manifest,
    secret: input.secret,
    transaction: {
      kind: "restore", passId: `restore-${randomUUID()}`,
      previousHead: fs.readFileSync(/*turbopackIgnore: true*/ input.paths.headPath, "utf8"),
      nextHead: serializeCodevalancheAgentDurableEventLogHead(head),
      nextLedger: null, tempEvents: tempName, eventsBytes: written, eventsSha256: digest.digest("hex"), backupDir: null,
    },
  })
}

/** Leftovers of an attempt that never reached its transaction file. */
function removeTempJournals(paths: Pick<CodevalancheAgentDurableEventLogPaths, "rootDir">): void {
  let names: string[] = []
  try { names = fs.readdirSync(/*turbopackIgnore: true*/ paths.rootDir) } catch { return }
  for (const name of names) {
    if (/^events\.jsonl\.(?:compacting|restoring)-[A-Za-z0-9-]+$/u.test(name)) {
      fs.rmSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ paths.rootDir, name), { force: true })
    }
  }
}

/**
 * n10 H2.5 with #182: a restore's temps are copies of a backup, the journal
 * before masking; they go like a committed backup does. What a stopped pass
 * left of the new journal or the archive holds masked data only and stays for
 * the owner's Delete (Settings > Disk space). The caller holds the compaction lock.
 */
export function removeRestoringTemps(paths: Pick<CodevalancheAgentDurableEventLogPaths, "rootDir">): void {
  let names: string[] = []
  try { names = fs.readdirSync(/*turbopackIgnore: true*/ paths.rootDir) } catch { return }
  for (const name of names) {
    if (/^events\.jsonl\.restoring-[A-Za-z0-9-]+$/u.test(name)) {
      fs.rmSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ paths.rootDir, name), { force: true })
    }
  }
}

export function sha256OfFile(filePath: string, bytes: number): string {
  const digest = createHash("sha256")
  copyPrefix(filePath, bytes, (chunk) => { digest.update(chunk) })
  return digest.digest("hex")
}

/** Streams exactly the first `bytes` of a file, 1 MiB at a time; fails if it is shorter. */
export function copyPrefix(filePath: string, bytes: number, sink: (chunk: Buffer) => void): void {
  const handle = fs.openSync(/*turbopackIgnore: true*/ filePath, "r")
  const buffer = Buffer.allocUnsafe(1024 * 1024)
  try {
    let position = 0
    while (position < bytes) {
      const got = fs.readSync(handle, buffer, 0, Math.min(buffer.length, bytes - position), position)
      if (got === 0) throw new Error("codevalanche_agent_journal_prefix_truncated")
      sink(Buffer.from(buffer.subarray(0, got)))
      position += got
    }
  } finally {
    fs.closeSync(handle)
  }
}

/**
 * Every file a compaction or a restore creates or replaces lives under the
 * journal root. Its path is re-derived there right before the write -- as the
 * append transaction and the sealed index do -- so a junction or link swapped
 * into the root's tree cannot send a backup, an archive or a rewritten journal
 * anywhere else: the write is refused instead.
 */
export function containedUnderJournalRoot(rootDir: string, filePath: string, createParentDirectory = false): string {
  return prepareContainedWriteUnderRootSync({
    containmentRoot: rootDir, filePath, refusalLabel: "Codevalanche agent journal archive compaction", createParentDirectory,
  })
}

/** Writes and fsyncs a small file under the journal root through a temp name, as the head is written. */
export function writeDurably(rootDir: string, filePath: string, contents: string): void {
  const tempPath = containedUnderJournalRoot(rootDir, `${filePath}.${process.pid}.${randomUUID()}.tmp`)
  createExclusiveFileSync(/*turbopackIgnore: true*/ tempPath, contents, { mode: 0o600 })
  let published = false
  try {
    renameWithRetry(rootDir, tempPath, filePath)
    published = true
  } finally {
    if (!published) fs.rmSync(/*turbopackIgnore: true*/ tempPath, { force: true })
  }
}

/**
 * Windows: a scanner or indexer that has a file open without delete sharing
 * makes a rename fail with EPERM/EBUSY/EACCES for a moment. A few short waits,
 * then the error is the caller's.
 */
export function renameWithRetry(rootDir: string, from: string, to: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      // One attempt per pass: this loop owns the retry and re-checks containment each time.
      moveEntrySync(/*turbopackIgnore: true*/ from, containedUnderJournalRoot(rootDir, to), { budgetMs: 0 })
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (attempt >= 9 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * (attempt + 1))
    }
  }
}

function readTransaction(transactionPath: string, secret: string): CodevalancheAgentJournalSwapTransaction | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ transactionPath, "utf8")) as CodevalancheAgentJournalSwapTransaction
    if (parsed.v !== 1 || typeof parsed.mac !== "string" || !/^[a-f0-9]{64}$/.test(parsed.mac)) return null
    if (typeof parsed.tempEvents !== "string" || !/^events\.jsonl\.(?:compacting|restoring)-[A-Za-z0-9-]+$/u.test(parsed.tempEvents)) return null
    const { mac, ...unsigned } = parsed
    return timingSafeEqual(Buffer.from(macOf(unsigned, secret), "hex"), Buffer.from(mac, "hex")) ? parsed : null
  } catch {
    return null
  }
}

function report(paths: CodevalancheAgentDurableEventLogPaths, code: string, detail: string): void {
  try {
    reportCodevalancheAgentDurableEventLogIssue({ code, reason: detail.slice(0, 120), rootDir: paths.rootDir, fallback: "boot_recovery" })
  } catch {
    // Reporting must never change the recovery.
  }
}

function macOf(unsigned: unknown, secret: string): string {
  return createHmac("sha256", secret).update(stableStringify({ domain: MAC_DOMAIN, payload: unsigned })).digest("hex")
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`
  if (!value || typeof value !== "object") return JSON.stringify(value)
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`
}
