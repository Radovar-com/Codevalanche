import { createHmac, randomUUID, timingSafeEqual } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { createExclusiveFileSync, moveEntrySync } from "../../desktop/bridge/durable-file-io.mjs"
import { readCodevalancheAgentDurableEventLogAuditSecret } from "./codevalancheAgentDurableEventLogAudit.ts"
import { readCodevalancheAgentDurableEventLogCommittedVersion } from "./codevalancheAgentDurableEventLogCacheVersion.ts"
import { reportCodevalancheAgentDurableEventLogIssue } from "./codevalancheAgentDurableEventLogDiagnostics.ts"
import {
  CODEVALANCHE_AGENT_DURABLE_EVENT_LOG_SEGMENT_LINES,
  normalizeCodevalancheAgentDurableRunSummary,
  parseCodevalancheAgentDurableEventLogSealedTail,
  parseCodevalancheAgentDurableEventLogSealing,
  restoreCodevalancheAgentDurableEventLogSealedIndex,
  sealCodevalancheAgentDurableEventLogIndex,
} from "./codevalancheAgentDurableEventLogSealedIndex.ts"
import { prepareContainedWriteUnderRootSync } from "../codevalanche/workspace/workspaceStoreFileTree.ts"
import {
  foldCodevalancheAgentDurableRunSummaryAttention,
  readCodevalancheAgentDurableEventLogIndexedEvents,
  type CodevalancheAgentDurableEventLogIndex,
} from "./codevalancheAgentDurableEventLogIndex.ts"
import type {
  CodevalancheAgentDurableEventAuditVerification,
  CodevalancheAgentDurableEventLogManifest,
  CodevalancheAgentDurableEventLogPaths,
} from "./codevalancheAgentDurableEventLog.ts"

/**
 * Two formats share `events.index-checkpoint.json` (#93):
 *
 *  - `@1`, the whole index (every position, every summary). Still READ, so the
 *    checkpoint an older build left behind opens without a walk; still WRITTEN
 *    while the journal has fewer lines than one sealed segment, where it is
 *    small by construction and an older build rolled back to can keep using it.
 *  - `@2`, a bounded head over sealed index segments
 *    (`codevalancheAgentDurableEventLogSealedIndex.ts`): frontier, verdict, id
 *    counters, the sealed digest and the unsealed tail. Its size does not depend
 *    on how much history precedes the tail. An older build does not know `@2`,
 *    misses on it and walks, exactly as it would on any other miss.
 *
 * Both are MAC'd under the journal's audit key with the schema as the MAC
 * domain, and both pass the same identity and freshness gate below.
 */
const LEGACY_SCHEMA = "codevalanche.event-log-index@1"
const SEALED_SCHEMA = "codevalanche.event-log-index@2"
const MAX_BYTES = 32 * 1024 * 1024
const FILE_NAME = "events.index-checkpoint.json"
type VerifiedIndex = { index: CodevalancheAgentDurableEventLogIndex; verification: CodevalancheAgentDurableEventAuditVerification }
type SerializedIndex = Omit<CodevalancheAgentDurableEventLogIndex, "runs" | "summaries" | "idCounters" | "sealing"> & {
  runs: Array<[string, CodevalancheAgentDurableEventLogIndex["runs"] extends Map<string, infer T> ? T : never]>
  summaries: Array<[string, CodevalancheAgentDurableEventLogIndex["summaries"] extends Map<string, infer T> ? T : never]>
  idCounters: Array<[string, number]>
}
type SealedPayloadIndex = Pick<CodevalancheAgentDurableEventLogIndex,
  "eventsPath" | "logId" | "committedVersion" | "frontier" | "totalEventCount" | "approximateBytes"> & {
  idCounters: Array<[string, number]>
}

/** Derived state only. Call under the journal's append lock, after WAL recovery.
 * The MAC authenticates the positions AND verdict, not merely the log's head.
 * Reuse requires the same manifest, key, physical artifacts and committed version.
 * An absent, invalid or oversized cache is a miss, never a journal verdict.
 * A miss that is not simply "absent" or "the journal moved on since" is
 * reported once per process (#93): a refused checkpoint is no longer silent.
 * External-key journals retain their existing strict verification policy.
 */
export function readCodevalancheAgentDurableEventLogCheckpoint(
  paths: CodevalancheAgentDurableEventLogPaths,
  manifest: CodevalancheAgentDurableEventLogManifest,
): VerifiedIndex | null {
  if (!manifest.audit || manifest.audit.keyStorage === "external_file") return null
  const audit = manifest.audit
  const filePath = path.join(paths.rootDir, FILE_NAME)
  let descriptor: number | null = null
  let size: number | undefined
  const refuse = (reason: string): null => {
    reportCodevalancheAgentDurableEventLogIssue({
      code: "checkpoint_read_refused", reason, ...(size === undefined ? {} : { bytes: size }),
      rootDir: paths.rootDir, fallback: "verified_walk",
    })
    return null
  }
  try {
    const stat = fs.lstatSync(/*turbopackIgnore: true*/ filePath)
    size = stat.size
    if (!stat.isFile() || stat.isSymbolicLink()) return refuse("not_a_regular_file")
    if (stat.size > MAX_BYTES) return refuse("oversized")
    descriptor = fs.openSync(/*turbopackIgnore: true*/ filePath, "r")
    const opened = fs.fstatSync(descriptor)
    if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev) return refuse("replaced_while_opening")
    if (opened.size > MAX_BYTES) return refuse("oversized")
    // Fixed-size read also bounds a file enlarged after fstat.
    const bytes = Buffer.alloc(opened.size)
    let offset = 0
    while (offset < bytes.length) {
      const read = fs.readSync(descriptor, bytes, offset, bytes.length - offset, offset)
      if (read === 0) return refuse("truncated_while_reading")
      offset += read
    }
    fs.closeSync(descriptor)
    descriptor = null
    const envelope = JSON.parse(bytes.toString("utf8")) as { payload?: unknown; mac?: unknown }
    if (typeof envelope.payload !== "string" || typeof envelope.mac !== "string" || !/^[a-f0-9]{64}$/.test(envelope.mac)) {
      return refuse("envelope_invalid")
    }
    const secret = readCodevalancheAgentDurableEventLogAuditSecret(paths, manifest, audit.keyId)
    const presented = Buffer.from(envelope.mac, "hex")
    const schema = [SEALED_SCHEMA, LEGACY_SCHEMA].find((candidate) =>
      timingSafeEqual(presented, Buffer.from(sign(candidate, envelope.payload as string, secret), "hex")))
    if (!schema) return refuse("mac_mismatch")
    const payload = JSON.parse(envelope.payload) as {
      schema: string; manifest: string; verification: CodevalancheAgentDurableEventAuditVerification
      index: SerializedIndex | SealedPayloadIndex; sealed?: unknown; tail?: unknown
    }
    const index = payload.index
    const verification = payload.verification
    if (payload.schema !== schema) return refuse("schema_mismatch")
    if (payload.manifest !== JSON.stringify(manifest) || index.eventsPath !== paths.eventsPath || index.logId !== audit.logId) {
      return refuse("identity_mismatch")
    }
    // The journal moved on since this was written: the ordinary miss, not a refusal.
    if (!index.committedVersion || index.committedVersion !== readCodevalancheAgentDurableEventLogCommittedVersion(paths)) return null
    if (!verification.ok || !verification.verified || verification.state !== "clean"
      || verification.mode !== "local_hmac_sha256" || verification.reason !== null
      || verification.eventCount !== index.totalEventCount
      || verification.signedEventCount !== index.totalEventCount
      || verification.totalCount !== index.totalEventCount
      || verification.eventCount !== index.frontier.verifiedLineCount
      || verification.lastMac !== index.frontier.lastMac) return refuse("verification_inconsistent")
    if (schema === SEALED_SCHEMA) {
      const sealed = index as SealedPayloadIndex
      return {
        verification,
        index: restoreCodevalancheAgentDurableEventLogSealedIndex({
          paths,
          manifest,
          base: {
            eventsPath: sealed.eventsPath,
            logId: sealed.logId,
            committedVersion: sealed.committedVersion,
            frontier: sealed.frontier,
            idCounters: new Map(sealed.idCounters),
            totalEventCount: sealed.totalEventCount,
            approximateBytes: sealed.approximateBytes,
          },
          sealing: parseCodevalancheAgentDurableEventLogSealing(payload.sealed, sealed.frontier.verifiedLineCount),
          tail: parseCodevalancheAgentDurableEventLogSealedTail(payload.tail),
        }),
      }
    }
    const legacy = index as SerializedIndex & { sealing?: unknown }
    const { sealing: _ignored, ...whole } = legacy
    void _ignored
    const restored: VerifiedIndex = {
      verification,
      index: { ...whole, runs: new Map(whole.runs), summaries: new Map(whole.summaries), idCounters: new Map(whole.idCounters) },
    }
    for (const summary of restored.index.summaries.values()) normalizeCodevalancheAgentDurableRunSummary(summary)
    return restored
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null
    return refuse(describeFailure(error))
  } finally {
    if (descriptor !== null) fs.closeSync(descriptor)
  }
}

/** Best effort: losing a checkpoint must never fail a committed journal operation.
 * The caller owns the append lock and supplies only an index from a verified walk
 * or the existing verified append path. No event text or credential is persisted.
 * A journal with at least one complete segment gets the bounded `@2` head; every
 * refusal is reported once per process, with the size and the reason (#93).
 */
export function writeCodevalancheAgentDurableEventLogCheckpoint(
  paths: CodevalancheAgentDurableEventLogPaths,
  manifest: CodevalancheAgentDurableEventLogManifest,
  verified: VerifiedIndex,
): boolean {
  if (!manifest.audit || manifest.audit.keyStorage === "external_file") return false
  const audit = manifest.audit
  let temporary: string | null = null
  const refuse = (reason: string, bytes?: number): false => {
    reportCodevalancheAgentDurableEventLogIssue({
      code: "checkpoint_write_refused", reason, ...(bytes === undefined ? {} : { bytes }),
      rootDir: paths.rootDir, fallback: "previous_checkpoint_kept",
    })
    return false
  }
  try {
    const { index, verification } = verified
    if (!verification.ok || !verification.verified || verification.state !== "clean") return refuse("verification_not_clean")
    if (!index.committedVersion) return refuse("artifacts_unsealable")
    if (index.committedVersion !== readCodevalancheAgentDurableEventLogCommittedVersion(paths)) return refuse("journal_moved_under_lock")
    const secret = readCodevalancheAgentDurableEventLogAuditSecret(paths, manifest, audit.keyId)
    foldUnknownRecoveryState(paths, index)
    let schema = LEGACY_SCHEMA
    let payload: string
    let sealing: CodevalancheAgentDurableEventLogIndex["sealing"]
    if (index.totalEventCount < CODEVALANCHE_AGENT_DURABLE_EVENT_LOG_SEGMENT_LINES) {
      const { sealing: _unsealed, ...whole } = index
      void _unsealed
      payload = JSON.stringify({
        schema, manifest: JSON.stringify(manifest), verification,
        index: { ...whole, runs: [...index.runs], summaries: [...index.summaries], idCounters: [...index.idCounters] },
      })
    } else {
      const sealed = sealCodevalancheAgentDurableEventLogIndex({ paths, manifest, index, secret })
      schema = SEALED_SCHEMA
      sealing = sealed.sealing
      const head: SealedPayloadIndex = {
        eventsPath: index.eventsPath,
        logId: index.logId,
        committedVersion: index.committedVersion,
        frontier: index.frontier,
        totalEventCount: index.totalEventCount,
        approximateBytes: index.approximateBytes,
        idCounters: [...index.idCounters],
      }
      payload = JSON.stringify({
        schema, manifest: JSON.stringify(manifest), verification, index: head, sealed: sealed.sealing, tail: sealed.tail,
      })
    }
    const payloadBytes = Buffer.byteLength(payload)
    if (payloadBytes > MAX_BYTES / 2) return refuse("oversized", payloadBytes)
    const bytes = JSON.stringify({ payload, mac: sign(schema, payload, secret) })
    const destination = path.join(paths.rootDir, FILE_NAME)
    temporary = prepareContainedWriteUnderRootSync({
      containmentRoot: paths.rootDir, filePath: `${destination}.${process.pid}.${randomUUID()}.tmp`,
      refusalLabel: "Codevalanche event index checkpoint", createParentDirectory: false,
    })
    createExclusiveFileSync(/*turbopackIgnore: true*/ temporary, bytes, { mode: 0o600 })
    const containedDestination = prepareContainedWriteUnderRootSync({
      containmentRoot: paths.rootDir, filePath: destination,
      refusalLabel: "Codevalanche event index checkpoint", createParentDirectory: false,
    })
    moveEntrySync(temporary, containedDestination)
    temporary = null
    // Only once the head naming them is durable do the sealed segments become
    // what this index chains its next checkpoint onto.
    if (sealing) index.sealing = sealing
    return true
  } catch (error) {
    return refuse(describeFailure(error))
  } finally {
    if (temporary !== null) {
      try { fs.rmSync(/*turbopackIgnore: true*/ temporary, { force: true }) } catch { /* disposable cache */ }
    }
  }
}

/**
 * #83: a NON-TERMINAL run whose summary came from a checkpoint older than the
 * folded attention fields (18 Sep) says "attention unknown", and checkpoints
 * since then carried that "unknown" forward unchanged. The running surface
 * cannot answer an unknown summary from the index, so it replayed that run's
 * events in every process, forever: the owner's 11 runs from July to 6 Sep.
 *
 * The writer folds such a summary ONCE, from that run's own events (the same
 * per-run indexed read the projections use, under the append lock, never on
 * the open path), exactly as the walk folds it. The checkpoint it then writes
 * carries the run's recovery state, so no later start re-reads the run. Nothing
 * is appended and no run changes status. A run it cannot read stays unknown --
 * replayed as before -- and the failure is reported.
 */
function foldUnknownRecoveryState(paths: CodevalancheAgentDurableEventLogPaths, index: CodevalancheAgentDurableEventLogIndex): void {
  for (const summary of index.summaries.values()) {
    if (summary.terminal || summary.attentionStateKnown === true) continue
    try {
      const { events, truncated } = readCodevalancheAgentDurableEventLogIndexedEvents({ index, runId: summary.runId })
      if (truncated || events.length !== summary.eventCount || events.some((event) => event.runId !== summary.runId)) {
        throw new Error("codevalanche_agent_event_log_recovery_fold_mismatch")
      }
      const folded = { ...summary, pendingApprovalIds: [] as string[], pendingUserQuestionId: null as string | null }
      for (const event of events) foldCodevalancheAgentDurableRunSummaryAttention(folded, event)
      summary.pendingApprovalIds = folded.pendingApprovalIds
      summary.pendingUserQuestionId = folded.pendingUserQuestionId
      summary.attentionStateKnown = true
    } catch (error) {
      reportCodevalancheAgentDurableEventLogIssue({
        code: "recovery_state_unfolded", reason: describeFailure(error), rootDir: paths.rootDir, fallback: "replayed_per_process",
      })
    }
  }
}

function sign(schema: string, payload: string, secret: string): string {
  return createHmac("sha256", secret).update(`${schema}\0`).update(payload).digest("hex")
}

/** A stable token for a failure: an errno code, a product error code, or the error's class. */
function describeFailure(error: unknown): string {
  const code = (error as NodeJS.ErrnoException)?.code
  if (typeof code === "string" && code) return code
  if (error instanceof SyntaxError) return "corrupt_json"
  const message = error instanceof Error ? error.message : String(error)
  const token = /^[a-z][a-z0-9_:.-]*/i.exec(message)?.[0]
  return (token && token.length >= 8 ? token : message).slice(0, 160)
}
