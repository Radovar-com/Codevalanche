import fs from "node:fs"
import path from "node:path"
import { createExclusiveFileSync, moveEntrySync } from "../../desktop/bridge/durable-file-io.mjs"

import {
  buildCodevalancheAgentDurableEventLogHead,
  ensureCodevalancheAgentDurableEventLogAuditKey,
  resolveCodevalancheAgentDurableEventLogAuditKeyPath,
} from "./codevalancheAgentDurableEventLogAudit.ts"
import {
  verifyCodevalancheAgentDurableEventLogAuditStreaming,
  type CodevalancheAgentDurableEventLogIndex,
} from "./codevalancheAgentDurableEventLogIndex.ts"
import { scanCodevalancheAgentDurableEventLogJsonl } from "./codevalancheAgentDurableEventLogScan.ts"
import { captureCodevalancheAgentDurableEventLogCacheVersion } from "./codevalancheAgentDurableEventLogCacheVersion.ts"
import { readCodevalancheAgentDurableEventLogCheckpoint, writeCodevalancheAgentDurableEventLogCheckpoint } from "./codevalancheAgentDurableEventLogCheckpoint.ts"
import { prepareContainedWriteUnderRootSync } from "../codevalanche/workspace/workspaceStoreFileTree.ts"
import { recoverCodevalancheAgentDurableEventTransactionIfPresent } from "./codevalancheAgentDurableEventLogTransaction.ts"
import { recoverCodevalancheAgentJournalSwapIfPresent } from "./codevalancheAgentDurableEventLogCompactionRecovery.ts"
import { withCodevalancheFileLock } from "./codevalancheAgentRunLease.ts"
import { resolveCodevalancheFileLockTimeoutMsForFiles } from "./codevalancheFileLock.ts"
import type {
  CodevalancheAgentDurableEventAuditVerification,
  CodevalancheAgentDurableEventLogManifest,
  CodevalancheAgentDurableEventLogPaths,
} from "./codevalancheAgentDurableEventLog.ts"

/**
 * What initialization proved on its way in.
 *
 * Opening a signed log obtains a verified index: either a full HMAC walk or
 * an authenticated checkpoint bound to exactly the same committed artifacts.
 * `verification` carries that verdict out rather than paying for another walk.
 * A stale or unauthenticated checkpoint cannot supply the verdict. It is null
 * only where neither verification nor verified reuse happened:
 * a log this call just created, and a legacy unsigned manifest.
 */
export type CodevalancheAgentDurableEventLogInitialization = {
  readSource?: "scan" | "checkpoint"
  durationMs?: number
  manifest: CodevalancheAgentDurableEventLogManifest
  verification: CodevalancheAgentDurableEventAuditVerification | null
  /**
   * The index the opening walk recorded, and the artifact fingerprint taken
   * under the same lock it walked under. A caller that is about to serve reads
   * adopts this instead of walking the chain a second time on bytes nothing has
   * touched. `null` wherever `verification` is null: no walk happened, so there
   * is nothing to carry.
   *
   * It carries POSITIONS, not events. The whole point of Lot 5 is that opening
   * a 449 MB journal must not put 449 MB of parsed events into the process.
   */
  verifiedRead: CodevalancheAgentDurableEventLogVerifiedRead | null
}

export type CodevalancheAgentDurableEventLogVerifiedRead = {
  index: CodevalancheAgentDurableEventLogIndex
  committedVersion: string | null
}

export function initializeCodevalancheAgentDurableEventLogAtPaths(
  paths: CodevalancheAgentDurableEventLogPaths,
  input: { createdAt: string; auditKeyPath?: string },
): CodevalancheAgentDurableEventLogManifest {
  return initializeCodevalancheAgentDurableEventLogAtPathsWithVerification(paths, input).manifest
}

export function initializeCodevalancheAgentDurableEventLogAtPathsWithVerification(
  paths: CodevalancheAgentDurableEventLogPaths,
  input: { createdAt: string; auditKeyPath?: string },
): CodevalancheAgentDurableEventLogInitialization {
  const startedAt = performance.now()
  // A checkpoint miss walks the WHOLE HMAC chain under these two locks,
  // so the time that holder needs is linear in the log's size. A waiter
  // budgeted at a flat 2 s therefore timed out with certainty on a large log
  // -- not because anything was wrong, but because it asked a peer doing
  // seconds of legitimate work to finish in two. The wait now scales with the
  // same bytes the holder has to walk; see the derivation on
  // `resolveCodevalancheFileLockTimeoutMsForFiles`.
  const timeoutMs = resolveCodevalancheFileLockTimeoutMsForFiles([paths.eventsPath, paths.auditPath])
  const initialized = withCodevalancheFileLock({
    lockPath: path.join(paths.rootDir, "initialize.lock"),
    onHeld: "codevalanche_agent_event_log_initialize_lock_held",
    timeoutMs,
    progressPath: paths.headPath,
    fn: () => withCodevalancheFileLock({
      lockPath: path.join(paths.rootDir, "events.append.lock"),
      onHeld: "codevalanche_agent_event_log_append_lock_held",
      timeoutMs,
      progressPath: paths.headPath,
      fn: () => initializeLocked(paths, input),
    }),
  })
  return { ...initialized, durationMs: performance.now() - startedAt }
}

export function readCodevalancheAgentDurableEventLogManifestAtPaths(
  paths: CodevalancheAgentDurableEventLogPaths,
): CodevalancheAgentDurableEventLogManifest {
  const parsed = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ paths.manifestPath, "utf8")) as CodevalancheAgentDurableEventLogManifest
  if (parsed.schemaVersion !== 1 && parsed.schemaVersion !== 2) {
    throw new Error(`unsupported_codevalanche_agent_event_log_schema:${parsed.schemaVersion}`)
  }
  if (parsed.storageEngine !== "jsonl") throw new Error(`unsupported_codevalanche_agent_event_log_engine:${parsed.storageEngine}`)
  if (parsed.schemaVersion === 1 && parsed.audit) {
    throw new Error("codevalanche_agent_event_log_signed_v1_requires_explicit_migration")
  }
  if (parsed.schemaVersion === 2 && !parsed.audit) {
    throw new Error("codevalanche_agent_event_log_signed_v2_audit_missing")
  }
  if (parsed.audit) {
    if (parsed.audit.mode !== "local_hmac_sha256") {
      throw new Error(`unsupported_codevalanche_agent_event_log_audit:${parsed.audit.mode}`)
    }
    if (parsed.audit.algorithm !== "hmac-sha256") {
      throw new Error(`unsupported_codevalanche_agent_event_log_audit_algorithm:${parsed.audit.algorithm}`)
    }
    if (!parsed.audit.keyId) throw new Error("missing_codevalanche_agent_event_log_audit_key_id")
    if (!parsed.audit.logId) throw new Error("missing_codevalanche_agent_event_log_audit_log_id")
  }
  return parsed
}

function initializeLocked(
  paths: CodevalancheAgentDurableEventLogPaths,
  input: { createdAt: string; auditKeyPath?: string },
): CodevalancheAgentDurableEventLogInitialization {
  if (fs.existsSync(/*turbopackIgnore: true*/ paths.manifestPath)) {
    const saved = readCodevalancheAgentDurableEventLogManifestAtPaths(paths)
    if (!saved.audit) {
      if (fs.existsSync(/*turbopackIgnore: true*/ paths.anchorPath)) throw new Error("codevalanche_agent_event_log_legacy_manifest_conflicts_anchor")
      return { manifest: saved, verification: null, verifiedRead: null }
    }
    requireSignedArtifact(paths.eventsPath, "codevalanche_agent_event_log_events_missing")
    requireSignedArtifact(paths.auditPath, "codevalanche_agent_event_log_audit_missing")
    requireSignedArtifact(paths.headPath, "codevalanche_agent_event_log_head_missing")
    requireSignedArtifact(paths.anchorPath, "codevalanche_agent_event_log_anchor_missing")
    requireSignedArtifact(
      resolveCodevalancheAgentDurableEventLogAuditKeyPath(paths, saved.audit as NonNullable<typeof saved.audit>),
      "codevalanche_agent_event_log_audit_key_missing",
    )
    // A (archive compaction): a swap a kill interrupted is finished or undone
    // first, so the append transaction below always meets a whole journal.
    recoverCodevalancheAgentJournalSwapIfPresent({ paths, manifest: saved })
    recoverCodevalancheAgentDurableEventTransactionIfPresent({ paths, manifest: saved })
    const checkpoint = readCodevalancheAgentDurableEventLogCheckpoint(paths, saved)
    if (checkpoint) return {
      manifest: saved, verification: checkpoint.verification, readSource: "checkpoint",
      verifiedRead: { index: checkpoint.index, committedVersion: checkpoint.index.committedVersion },
    }
    // Walk the chain ONCE, through a fixed window, recording each verified
    // line's position as it goes. The walk is unchanged -- same lines, same
    // chain, same verdict -- but what it leaves behind is an index rather than
    // the file.
    const walked = verifyCodevalancheAgentDurableEventLogAuditStreaming({
      paths,
      manifest: saved,
      buildIndex: true,
    })
    const verification = walked.verification
    if (!verification.verified || verification.state !== "clean" || !walked.index) {
      throw new Error(buildNotCleanError(verification))
    }
    // Captured while this call still holds the append lock the walk was taken
    // under, so a writer that lands the moment the lock is released is seen as
    // a version change rather than silently absorbed into a stale index.
    const committedVersion = captureCodevalancheAgentDurableEventLogCacheVersion(paths)
    walked.index.committedVersion = committedVersion
    writeCodevalancheAgentDurableEventLogCheckpoint(paths, saved, { index: walked.index, verification })
    return { manifest: saved, verification, readSource: "scan", verifiedRead: { index: walked.index, committedVersion } }
  }

  if (fs.existsSync(/*turbopackIgnore: true*/ paths.anchorPath)) {
    throw new Error("codevalanche_agent_event_log_anchor_exists_without_manifest")
  }
  const hasLegacyEvents = fs.existsSync(/*turbopackIgnore: true*/ paths.eventsPath)
    && scanCodevalancheAgentDurableEventLogJsonl({
      filePath: paths.eventsPath,
      // One line is all this question needs; the scan stops there rather than
      // reading a legacy journal of unknown size to answer "is it empty".
      visit: () => "stop",
    }).lineCount > 0
  if (hasLegacyEvents && !fs.existsSync(/*turbopackIgnore: true*/ paths.auditPath) && !fs.existsSync(/*turbopackIgnore: true*/ paths.headPath)) {
    return {
      manifest: { schemaVersion: 1, storageEngine: "jsonl", createdAt: input.createdAt },
      verification: null,
      verifiedRead: null,
    }
  }
  const rootArtifacts = [paths.eventsPath, paths.auditPath, paths.headPath, paths.transactionPath, paths.auditKeyPath]
  if (rootArtifacts.some((filePath) => fs.existsSync(/*turbopackIgnore: true*/ filePath))) {
    throw new Error("codevalanche_agent_event_log_incomplete_initialization")
  }

  const auditKeyPath = input.auditKeyPath ? path.resolve(input.auditKeyPath) : paths.auditKeyPath
  const localKeyExisted = !input.auditKeyPath && fs.existsSync(/*turbopackIgnore: true*/ auditKeyPath)
  const created: string[] = []
  let manifestCommitted = false
  try {
    const audit = ensureCodevalancheAgentDurableEventLogAuditKey(paths, input)
    if (!input.auditKeyPath && !localKeyExisted) created.push(auditKeyPath)
    const manifest: CodevalancheAgentDurableEventLogManifest = {
      schemaVersion: 2,
      storageEngine: "jsonl",
      createdAt: input.createdAt,
      audit,
    }
    writeExclusive(paths.eventsPath, "")
    created.push(paths.eventsPath)
    writeExclusive(paths.auditPath, "")
    created.push(paths.auditPath)
    const head = buildCodevalancheAgentDurableEventLogHead({
      paths,
      manifest,
      eventCount: 0,
      lastMac: null,
      eventsBytes: 0,
      auditBytes: 0,
    })
    writeExclusive(paths.headPath, `${JSON.stringify(head, null, 2)}\n`)
    created.push(paths.headPath)
    writeExclusive(paths.anchorPath, `${JSON.stringify(head, null, 2)}\n`)
    created.push(paths.anchorPath)
    writeAtomicCommit(paths.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    manifestCommitted = true
    // A log this call just created has nothing to verify: zero events, and the
    // head and anchor were written from the same in-memory value moments ago.
    // Reporting `null` rather than a synthesized "clean" keeps the rule that
    // only a real chain walk may say a log verified.
    return { manifest: readCodevalancheAgentDurableEventLogManifestAtPaths(paths), verification: null, verifiedRead: null }
  } catch (error) {
    if (!manifestCommitted) {
      fs.rmSync(/*turbopackIgnore: true*/ paths.manifestPath, { force: true })
      for (const filePath of created.reverse()) fs.rmSync(/*turbopackIgnore: true*/ filePath, { force: true })
    }
    throw error
  }
}

function writeAtomicCommit(filePath: string, contents: string): void {
  fs.mkdirSync(/*turbopackIgnore: true*/ path.dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  // Re-check containment immediately before each side effect: the temp write
  // and the rename are separate moments, and a junction swapped onto the
  // target's directory chain between them would redirect the commit. The
  // containment root is the target's own parent because the external anchor
  // deliberately lives OUTSIDE the log root; the physical walk still refuses
  // a link at any depth of the chain.
  const containedTempPath = prepareContainedWriteUnderRootSync({
    containmentRoot: path.dirname(filePath),
    filePath: tempPath,
    refusalLabel: "Codevalanche agent event log manifest temp file",
    createParentDirectory: false,
  })
  try {
    createExclusiveFileSync(/*turbopackIgnore: true*/ containedTempPath, contents)
    if (fs.existsSync(/*turbopackIgnore: true*/ filePath)) throw new Error("codevalanche_agent_event_log_manifest_commit_conflict")
    const containedManifestPath = prepareContainedWriteUnderRootSync({
      containmentRoot: path.dirname(filePath),
      filePath,
      refusalLabel: "Codevalanche agent event log manifest",
      createParentDirectory: false,
    })
    moveEntrySync(containedTempPath, containedManifestPath)
  } finally {
    fs.rmSync(/*turbopackIgnore: true*/ tempPath, { force: true })
  }
}

function requireSignedArtifact(filePath: string, code: string): void {
  if (!fs.existsSync(/*turbopackIgnore: true*/ filePath)) throw new Error(code)
}

function writeExclusive(filePath: string, contents: string): void {
  fs.mkdirSync(/*turbopackIgnore: true*/ path.dirname(filePath), { recursive: true })
  // Re-check containment immediately before the write. The containment root is
  // the target's own parent because the external anchor deliberately lives
  // OUTSIDE the log root; the physical walk still refuses a link at any depth.
  const containedPath = prepareContainedWriteUnderRootSync({
    containmentRoot: path.dirname(filePath),
    filePath,
    refusalLabel: "Codevalanche agent event log artifact",
    createParentDirectory: false,
  })
  createExclusiveFileSync(/*turbopackIgnore: true*/ containedPath, contents)
}

function buildNotCleanError(verification: {
  state: string
  firstInvalidLine?: number
  reason: string | null
}): string {
  return [
    "codevalanche_agent_event_log_not_clean",
    verification.state,
    verification.firstInvalidLine || "unknown",
    verification.reason || "unknown",
  ].join(":")
}
