import { createHash, createHmac, timingSafeEqual } from "node:crypto"
import fs from "node:fs"

import {
  readCodevalancheAgentDurableEventLogAuditSecret,
} from "./codevalancheAgentDurableEventLogAudit.ts"
import { fileSizeOrZero, parseCodevalancheAgentEventLine } from "./codevalancheAgentDurableEventLogFileUtils.ts"
import { foldCodevalancheAgentDurableIdCounters } from "./codevalancheAgentDurableEventLogIdCounters.ts"
import {
  createCodevalancheAgentArchiveLedgerCheck,
  parseCodevalancheAgentDurableEventLogArchiveLedger,
  readCodevalancheAgentDurableEventLogArchiveLedgerRaw,
  type CodevalancheAgentArchiveLedgerCheck,
  type CodevalancheAgentDurableEventLogArchiveLedger,
} from "./codevalancheAgentDurableEventLogArchiveLedger.ts"
import {
  readCodevalancheAgentDurableEventLogLineSpans,
  scanCodevalancheAgentDurableEventLogJsonl,
} from "./codevalancheAgentDurableEventLogScan.ts"
import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"
import type {
  CodevalancheAgentDurableEventAuditEntry,
  CodevalancheAgentDurableEventAuditVerification,
  CodevalancheAgentDurableEventLogAuditManifest,
  CodevalancheAgentDurableEventLogHead,
  CodevalancheAgentDurableEventLogManifest,
  CodevalancheAgentDurableEventLogPaths,
} from "./codevalancheAgentDurableEventLog.ts"

/**
 * The per-run index, and the chain walk that is allowed to build it.
 *
 * WHAT THIS IS. A map from run id to the POSITIONS of that run's events in
 * `events.jsonl`, plus the frontier the chain walk reached while recording
 * them. It is ~9 bytes of index per event where the events themselves are
 * ~3.7 KB each: 121491 events indexed instead of materialised is the
 * difference between 575 MB resident and single-digit megabytes.
 *
 * WHAT THIS IS NOT. It is not the history, it does not replace the history, and
 * it authorises nothing. Every position in it was recorded by the SAME walk
 * that verified the HMAC chain up to that position -- `buildCodevalancheAgentDurableEventLogIndex`
 * has no way to record a line it did not verify, because it records from inside
 * the verification loop. A line past the verified frontier is not in the index,
 * so a caller cannot read it by accident. If the index is lost, wrong, or
 * suspected, the answer is to throw it away and walk the chain again: it is a
 * derived artifact and nothing but the journal is authoritative.
 *
 * HOW REUSE IS GATED. `committedVersion` is the durable log's own change
 * signal -- the head and anchor contents plus size/mtime/ctime/dev/ino of
 * `events.jsonl` and `events.audit.jsonl`. It is the SAME fingerprint the
 * append path uses to decide whether its own cache is current. An index whose
 * `committedVersion` no longer matches the files is not repaired and not
 * trusted; it is discarded and rebuilt by another verified walk.
 */

export type CodevalancheAgentDurableEventLogVerifiedFrontier = {
  /** Lines whose MAC, chain link, hash, run id and seq were all checked. */
  verifiedLineCount: number
  /** The MAC at that frontier -- what the next append must chain onto. */
  lastMac: string | null
  eventsBytes: number
  auditBytes: number
}

export type CodevalancheAgentDurableEventLogRunIndexEntry = {
  runId: string
  /** Positions in `events.jsonl`, in journal order. */
  byteOffsets: number[]
  byteLengths: number[]
  /** `seq` of each indexed event, in the same order, so a page can be found without reading. */
  seqs: number[]
  /** 1-based journal line numbers, in the same order. */
  lineNumbers: number[]
}

/**
 * The run-summary projection, recorded by the same verified walk.
 *
 * It is what lets a caller decide WHICH runs it cares about without reading a
 * single event: 402 summaries at a couple of hundred bytes each, against the
 * 449 MB the decision used to be made from. Every field comes from the run's
 * own events -- `workspaceId`/`workspaceRootRef`/`conversationId` from the
 * server-authored `run.started`, which is the only statement of ownership a
 * caller cannot author -- so the summary can be used for scoping as well as
 * for display. It is still not authorisation: the decision is taken against
 * this data by the same authorization service every route uses.
 */
export type CodevalancheAgentDurableRunSummary = {
  runId: string
  eventCount: number
  firstSeq: number
  lastSeq: number
  firstTs: string
  lastTs: string
  lastKind: string
  /** The run wrote `run.finished`, `run.failed` or `run.cancelled`. */
  terminal: boolean
  startedAt: string | null
  workspaceId: string | null
  workspaceRootRef: string | null
  conversationId: string | null
  /** Pending user affordances folded by the same verified walk. */
  pendingApprovalIds: string[]
  pendingUserQuestionId: string | null
  /** False only for a legacy checkpoint that predates the folded fields. */
  attentionStateKnown: boolean
  /**
   * The 1-based journal line of the event a tenant decision reads: the run's
   * `run.started` when it has one, its first event otherwise. A run with no
   * `run.started` resolves to a null scope and is admitted as unbound, so it
   * must still be represented by something or it would vanish from the
   * grouping and be silently refused.
   */
  authorizationLineNumber: number
}

export type CodevalancheAgentDurableEventLogIndex = {
  eventsPath: string
  /**
   * The identity of the LOG this index was verified from -- not of its current
   * contents.
   *
   * `committedVersion` moves on every append, so it cannot say "still the same
   * log"; `eventsPath` never moves, so it cannot say "a different log". A log
   * explicitly retired by `replaceCodevalancheAgentDurableEventLog` is
   * re-initialized at the SAME root with a new `logId`, and a new generation can
   * repeat a run id with the same event count and last seq. Anything that
   * remembers per-run work across ticks has to key on this too, or it can answer
   * from the retired generation. Null only for an index built without a signed
   * manifest, where nothing may be remembered anyway.
   */
  logId: string | null
  /** The fingerprint of the artifacts this index was built from. Null disables reuse. */
  committedVersion: string | null
  frontier: CodevalancheAgentDurableEventLogVerifiedFrontier
  runs: Map<string, CodevalancheAgentDurableEventLogRunIndexEntry>
  summaries: Map<string, CodevalancheAgentDurableRunSummary>
  /**
   * The highest `<prefix>_<n>` id the verified journal contains, per prefix,
   * folded by the walk that was already parsing every event. It exists so the
   * desktop id allocator does not have to take a SECOND whole-journal pass to
   * learn it -- 495 MB of disk at every process start, measured.
   */
  idCounters: Map<string, number>
  /** Run ids in the order their first event appears, which is the journal's own order. */
  runIds: string[]
  totalEventCount: number
  /** Bytes this index itself occupies, as an estimate, for the resident budget. */
  approximateBytes: number
  /**
   * The sealed index segments on disk this index already agrees with (#93,
   * `codevalancheAgentDurableEventLogSealedIndex.ts`). Absent means "nothing
   * sealed is known": the next checkpoint seals every complete segment again,
   * skipping files whose bytes already match.
   */
  sealing?: CodevalancheAgentDurableEventLogIndexSealing
}

/** `count` segments of `segmentLines` journal lines each, chained to `digest`. */
export type CodevalancheAgentDurableEventLogIndexSealing = {
  segmentLines: number
  count: number
  digest: string | null
}

const CODEVALANCHE_AGENT_RUN_TERMINAL_EVENT_KINDS = new Set(["run.finished", "run.failed", "run.cancelled"])

export type CodevalancheAgentDurableEventLogIndexedVerification = {
  verification: CodevalancheAgentDurableEventAuditVerification
  /**
   * The index the walk recorded, or null when the walk did not reach a clean
   * verdict. A journal that did not verify gets no index: positions recorded
   * from a chain that broke would be positions in a file nobody may read from.
   */
  index: CodevalancheAgentDurableEventLogIndex | null
}

/**
 * The streaming replacement for `verifyCodevalancheAgentDurableEventLogAuditFromFiles`.
 * (Lot G — G2: that whole-file form is gone from the product; it survives only as
 * the reference oracle in tests/_helpers/codevalancheDurableEventLogBatchOracle.mts,
 * and this is now the only verifier, crash recovery included.)
 *
 * Same bytes, same order, same verdicts -- with the whole file never in memory
 * and, on the clean path, the positions recorded as it goes. The two are one
 * function on purpose: an index built by a second pass could describe bytes the
 * first pass did not verify, and the rule is that only a verified walk may
 * record a position.
 *
 * ONE DELIBERATE DIFFERENCE IN PRECEDENCE, and it is not a weakening. The batch
 * form counts both files before walking, so a journal that is BOTH truncated
 * (more audit lines than event lines) and chain-broken earlier reports the
 * count mismatch. This form finds the chain break first, because it is walking.
 * To keep the verdicts identical it does not return at the break: it remembers
 * it and keeps counting the remaining event lines -- a cheap scan, taken only
 * on a journal that is already corrupt -- so the same precedence can be
 * applied at the end. Both forms refuse; they agree on which reason they give.
 */
export function verifyCodevalancheAgentDurableEventLogAuditStreaming(input: {
  paths: CodevalancheAgentDurableEventLogPaths
  manifest: CodevalancheAgentDurableEventLogManifest | null
  /** When true, record positions for every verified line. */
  buildIndex?: boolean
  committedVersion?: string | null
  chunkBytes?: number
  /**
   * Lot G — G2 (REL-01): verify ONLY the prefix this head commits, in place.
   *
   * Crash recovery names a head (the transaction's previous or next one) and
   * must prove that the first `eventsBytes`/`auditBytes` of the two files are
   * exactly the chain that head signs. The walk reads no byte past those
   * bounds, checks THIS head (fields, sizes, MAC) instead of the files' head
   * and anchor -- which recovery is about to rewrite -- and never copies or
   * decodes the journal whole.
   */
  committedPrefix?: CodevalancheAgentDurableEventLogHead
  /**
   * A (archive compaction): the ledger that names the lines a compaction
   * rewrote. Absent, the walk reads `events.archive-ledger.json` beside the
   * journal; given (even null), the walk uses exactly this one -- the
   * compactor verifies its new journal against the ledger it is about to commit.
   */
  archiveLedger?: CodevalancheAgentDurableEventLogArchiveLedger | null
}): CodevalancheAgentDurableEventLogIndexedVerification {
  const paths = input.paths
  const eventsFileExists = fs.existsSync(/*turbopackIgnore: true*/ paths.eventsPath)
  const eventsLimit = input.committedPrefix?.eventsBytes
  const auditLimit = input.committedPrefix?.auditBytes

  if (!input.manifest?.audit) {
    const lineCount = eventsFileExists ? countJsonlLines(paths.eventsPath, input.chunkBytes, eventsLimit) : 0
    return {
      verification: {
        mode: "legacy_unsigned",
        ok: false,
        verified: false,
        eventCount: lineCount,
        signedEventCount: 0,
        lastMac: null,
        reason: "legacy_unsigned_event_log",
        state: "legacy-unsigned",
        totalCount: lineCount,
      },
      index: null,
    }
  }

  if (!eventsFileExists) return artifactFailure("missing-events", "codevalanche_agent_event_log_events_missing")
  const eventLineCountIfNeeded = () => countJsonlLines(paths.eventsPath, input.chunkBytes, eventsLimit)
  if (!fs.existsSync(/*turbopackIgnore: true*/ paths.auditPath)) {
    return artifactFailure("missing-audit", "codevalanche_agent_event_log_audit_missing", eventLineCountIfNeeded())
  }
  if (!fs.existsSync(/*turbopackIgnore: true*/ paths.headPath)) {
    return artifactFailure("missing-head", "codevalanche_agent_event_log_head_missing", eventLineCountIfNeeded())
  }
  if (!fs.existsSync(/*turbopackIgnore: true*/ paths.anchorPath)) {
    return artifactFailure("missing-anchor", "codevalanche_agent_event_log_anchor_missing", eventLineCountIfNeeded())
  }

  const auditManifest = input.manifest.audit
  const secret = readCodevalancheAgentDurableEventLogAuditSecret(paths, input.manifest, auditManifest.keyId)
  // The audit file is an order of magnitude smaller than the events file (45 MB
  // against 449 MB on the owner's journal) and every line of it is needed to
  // walk the chain, so it is read as lines. The events file -- the one that
  // dominates -- is the one that streams.
  const auditLines = readAuditLines(paths.auditPath, input.chunkBytes, auditLimit)
  let ledgerCheck: CodevalancheAgentArchiveLedgerCheck | null = null
  try {
    const raw = input.archiveLedger !== undefined ? null : readCodevalancheAgentDurableEventLogArchiveLedgerRaw(paths)
    const ledger = input.archiveLedger !== undefined
      ? input.archiveLedger
      : raw === null ? null : parseCodevalancheAgentDurableEventLogArchiveLedger({ raw, manifest: input.manifest, secret })
    ledgerCheck = ledger ? createCodevalancheAgentArchiveLedgerCheck(ledger) : null
  } catch (error) {
    return {
      verification: mismatchVerification({
        linesTotal: eventLineCountIfNeeded(),
        auditLinesTotal: auditLines.length,
        lineNumber: 1,
        lastMac: null,
        reason: error instanceof Error && error.message.startsWith("codevalanche_agent_event_log_archive_ledger")
          ? error.message
          : "codevalanche_agent_event_log_archive_ledger_unreadable",
      }),
      index: null,
    }
  }

  const runs = new Map<string, CodevalancheAgentDurableEventLogRunIndexEntry>()
  const summaries = new Map<string, CodevalancheAgentDurableRunSummary>()
  const idCounters = new Map<string, number>()
  const runIds: string[] = []
  let previousMac: string | null = null
  let lastMac: string | null = null
  let verifiedLineCount = 0
  let totalEventLineCount = 0
  let pendingMismatch: { lineNumber: number; lastMac: string | null; reason: string } | null = null
  let unsignedTail = false

  scanCodevalancheAgentDurableEventLogJsonl({
    filePath: paths.eventsPath,
    ...(input.chunkBytes === undefined ? {} : { chunkBytes: input.chunkBytes }),
    ...(eventsLimit === undefined ? {} : { maxBytes: eventsLimit }),
    visit: (line) => {
      totalEventLineCount = line.lineNumber
      // Past a break, or past the signed prefix, there is nothing left to check
      // -- but the lines still have to be COUNTED, because `totalCount` and the
      // truncation precedence below are stated in whole-file terms.
      if (pendingMismatch || unsignedTail) return
      if (line.lineNumber > auditLines.length) { unsignedTail = true; return }
      const auditLine = auditLines[line.lineNumber - 1] as string
      let event: CodevalancheAgentEvent
      let audit: CodevalancheAgentDurableEventAuditEntry
      try {
        event = parseCodevalancheAgentEventLine(line.text, line.lineNumber)
        audit = parseCodevalancheAgentDurableAuditLine(auditLine, line.lineNumber)
      } catch (error) {
        pendingMismatch = {
          lineNumber: line.lineNumber,
          lastMac,
          reason: error instanceof Error ? error.message : String(error),
        }
        return
      }
      const eventHash = `sha256:${createHash("sha256").update(line.text).digest("hex")}`
      // A line the archive ledger names was rewritten by a compaction: its
      // original (the bytes the audit hashed) is in the archive, and the ledger
      // digest -- checked once the walk ends -- vouches for the live text.
      const rewritten = ledgerCheck !== null && ledgerCheck.isRewritten(line.lineNumber)
      const mismatchReason =
        audit.line !== line.lineNumber ? `codevalanche_agent_event_log_audit_line_mismatch:${line.lineNumber}` :
        audit.runId !== event.runId ? `codevalanche_agent_event_log_audit_run_mismatch:${line.lineNumber}` :
        audit.seq !== event.seq ? `codevalanche_agent_event_log_audit_seq_mismatch:${line.lineNumber}` :
        audit.algorithm !== auditManifest.algorithm ? `codevalanche_agent_event_log_audit_algorithm_mismatch:${line.lineNumber}` :
        audit.keyId !== auditManifest.keyId ? `codevalanche_agent_event_log_audit_key_mismatch:${line.lineNumber}` :
        audit.eventHash !== eventHash && !rewritten ? `codevalanche_agent_event_log_audit_event_hash_mismatch:${line.lineNumber}` :
        audit.previousMac !== previousMac ? `codevalanche_agent_event_log_audit_chain_mismatch:${line.lineNumber}` :
        audit.mac !== signCodevalancheAgentDurableAuditEntry(audit, secret) ? `codevalanche_agent_event_log_audit_mac_mismatch:${line.lineNumber}` :
        null
      if (mismatchReason) {
        pendingMismatch = { lineNumber: line.lineNumber, lastMac, reason: mismatchReason }
        return
      }
      if (rewritten) (ledgerCheck as CodevalancheAgentArchiveLedgerCheck).fold(line.lineNumber, audit.eventHash, eventHash)
      previousMac = audit.mac
      lastMac = audit.mac
      verifiedLineCount = line.lineNumber
      // Recorded from INSIDE the verification, after the line passed. There is
      // no path in this function that records a position for a line that did
      // not verify.
      if (input.buildIndex) {
        let entry = runs.get(event.runId)
        if (!entry) {
          entry = { runId: event.runId, byteOffsets: [], byteLengths: [], seqs: [], lineNumbers: [] }
          runs.set(event.runId, entry)
          runIds.push(event.runId)
        }
        entry.byteOffsets.push(line.byteOffset)
        entry.byteLengths.push(line.byteLength)
        entry.seqs.push(event.seq)
        entry.lineNumbers.push(line.lineNumber)
        recordCodevalancheAgentDurableRunSummaryEvent(summaries, event, line.lineNumber)
        foldCodevalancheAgentDurableIdCounters(idCounters, event)
      }
    },
  })

  // The batch form checks this BEFORE walking, so it wins over a chain break
  // found earlier. Same precedence here, applied once the whole-file count is
  // known.
  if (auditLines.length > totalEventLineCount) {
    return {
      verification: mismatchVerification({
        linesTotal: totalEventLineCount,
        auditLinesTotal: auditLines.length,
        lineNumber: totalEventLineCount + 1,
        lastMac: null,
        reason: `codevalanche_agent_event_log_audit_count_mismatch:${auditLines.length}:${totalEventLineCount}`,
      }),
      index: null,
    }
  }
  if (pendingMismatch) {
    const mismatch = pendingMismatch as { lineNumber: number; lastMac: string | null; reason: string }
    return {
      verification: mismatchVerification({
        linesTotal: totalEventLineCount,
        auditLinesTotal: auditLines.length,
        lineNumber: mismatch.lineNumber,
        lastMac: mismatch.lastMac,
        reason: mismatch.reason,
      }),
      index: null,
    }
  }

  const ledgerFailure = ledgerCheck ? ledgerCheck.finish(verifiedLineCount) : null
  if (ledgerFailure) {
    return {
      verification: mismatchVerification({
        linesTotal: totalEventLineCount,
        auditLinesTotal: auditLines.length,
        lineNumber: 1,
        lastMac,
        reason: ledgerFailure,
      }),
      index: null,
    }
  }

  const signedLineCount = unsignedTail ? auditLines.length : totalEventLineCount
  if (!unsignedTail) {
    // A committed-prefix walk proves the prefix against the head it was given;
    // the files' head and anchor are what recovery is about to rewrite.
    const anchorFailure = input.committedPrefix ? null : verifyAnchor(paths)
    if (anchorFailure) {
      return {
        verification: {
          mode: "local_hmac_sha256",
          ok: false,
          verified: false,
          eventCount: 0,
          signedEventCount: auditLines.length,
          lastMac,
          reason: anchorFailure.reason,
          state: anchorFailure.state,
          totalCount: totalEventLineCount,
          firstInvalidLine: 1,
        },
        index: null,
      }
    }
    const headFailure = verifyHead({
      paths, audit: auditManifest, secret, eventCount: signedLineCount, lastMac,
      ...(input.committedPrefix ? { committedPrefix: input.committedPrefix } : {}),
    })
    if (headFailure) {
      return {
        verification: {
          mode: "local_hmac_sha256",
          ok: false,
          verified: false,
          eventCount: 0,
          signedEventCount: auditLines.length,
          lastMac,
          reason: headFailure,
          state: "head-mismatch",
          totalCount: totalEventLineCount,
          firstInvalidLine: 1,
        },
        index: null,
      }
    }
  }

  const verification: CodevalancheAgentDurableEventAuditVerification = {
    mode: "local_hmac_sha256",
    ok: !unsignedTail,
    verified: !unsignedTail,
    eventCount: signedLineCount,
    signedEventCount: auditLines.length,
    lastMac,
    reason: unsignedTail ? "unsigned_event_tail" : null,
    state: unsignedTail ? "unsigned-tail" : "clean",
    totalCount: totalEventLineCount,
    ...(unsignedTail ? { firstInvalidLine: auditLines.length + 1 } : {}),
  }
  if (!input.buildIndex || unsignedTail) return { verification, index: null }
  return {
    verification,
    index: {
      eventsPath: paths.eventsPath,
      logId: auditManifest.logId || null,
      committedVersion: input.committedVersion ?? null,
      frontier: {
        verifiedLineCount,
        lastMac,
        eventsBytes: eventsLimit ?? fileSizeOrZero(paths.eventsPath),
        auditBytes: auditLimit ?? fileSizeOrZero(paths.auditPath),
      },
      runs,
      summaries,
      idCounters,
      runIds,
      totalEventCount: verifiedLineCount,
      approximateBytes: estimateCodevalancheAgentDurableEventLogIndexBytes(runs),
    },
  }

  function artifactFailure(
    state: "missing-events" | "missing-audit" | "missing-head" | "missing-anchor",
    reason: string,
    totalCount = 0,
  ): CodevalancheAgentDurableEventLogIndexedVerification {
    return {
      verification: {
        mode: "local_hmac_sha256",
        ok: false,
        verified: false,
        eventCount: 0,
        signedEventCount: 0,
        lastMac: null,
        reason,
        state,
        totalCount,
        firstInvalidLine: 1,
      },
      index: null,
    }
  }
}

/**
 * Folds one verified event into its run's summary.
 *
 * Called from inside the verification loop, on a line that has just passed the
 * chain, so a summary can never describe an event the walk refused.
 */
function recordCodevalancheAgentDurableRunSummaryEvent(
  summaries: Map<string, CodevalancheAgentDurableRunSummary>,
  event: CodevalancheAgentEvent,
  lineNumber: number,
): void {
  const existing = summaries.get(event.runId)
  const terminal = CODEVALANCHE_AGENT_RUN_TERMINAL_EVENT_KINDS.has(event.kind)
  if (!existing) {
    const summary: CodevalancheAgentDurableRunSummary = {
      runId: event.runId,
      eventCount: 1,
      firstSeq: event.seq,
      lastSeq: event.seq,
      firstTs: event.ts,
      lastTs: event.ts,
      lastKind: event.kind,
      terminal,
      ...readCodevalancheAgentDurableRunStartedScope(event),
      pendingApprovalIds: [],
      pendingUserQuestionId: null,
      attentionStateKnown: true,
      authorizationLineNumber: lineNumber,
    }
    foldCodevalancheAgentDurableRunSummaryAttention(summary, event)
    summaries.set(event.runId, summary)
    return
  }
  existing.eventCount += 1
  // `lastSeq`/`lastTs` follow the JOURNAL's order, which is the order the
  // append path committed them in -- not the maximum of the two, because a
  // reader that wants "the newest event" wants the newest committed one.
  existing.lastSeq = event.seq
  existing.lastTs = event.ts
  existing.lastKind = event.kind
  foldCodevalancheAgentDurableRunSummaryAttention(existing, event)
  if (terminal) existing.terminal = true
  if (event.kind === "run.started") {
    const scope = readCodevalancheAgentDurableRunStartedScope(event)
    existing.startedAt = scope.startedAt
    existing.workspaceId = scope.workspaceId
    existing.workspaceRootRef = scope.workspaceRootRef
    existing.conversationId = scope.conversationId
    existing.authorizationLineNumber = lineNumber
  }
}

/** Preserve whether replay would expose an approval/question affordance.
 * This is display eligibility only, never authorization or an approval grant. */
export function foldCodevalancheAgentDurableRunSummaryAttention(
  summary: CodevalancheAgentDurableRunSummary,
  event: CodevalancheAgentEvent,
): void {
  if (["approval.requested", "approval.granted", "approval.rejected", "approval.batched"].includes(event.kind)) {
    const payload = event.payload as { approvalId?: unknown }
    const approvalId = typeof payload?.approvalId === "string" ? payload.approvalId.trim() : ""
    if (!approvalId) return
    if (event.kind === "approval.requested") {
      if (!summary.pendingApprovalIds.includes(approvalId)) summary.pendingApprovalIds.push(approvalId)
    } else {
      summary.pendingApprovalIds = summary.pendingApprovalIds.filter((id) => id !== approvalId)
    }
    return
  }
  if ([
    "user_question.requested",
    "user_question.answered",
    "user_question.resume_started",
    "user_question.cancelled",
    "user_question.timed_out",
  ].includes(event.kind)) {
    const payload = event.payload as { requestId?: unknown }
    const requestId = typeof payload?.requestId === "string" ? payload.requestId.trim() : ""
    if (!requestId) return
    if (event.kind === "user_question.requested") {
      summary.pendingUserQuestionId = requestId
    } else if (requestId === summary.pendingUserQuestionId) {
      summary.pendingUserQuestionId = null
    }
  }
}

function readCodevalancheAgentDurableRunStartedScope(event: CodevalancheAgentEvent): {
  startedAt: string | null
  workspaceId: string | null
  workspaceRootRef: string | null
  conversationId: string | null
} {
  if (event.kind !== "run.started") {
    return { startedAt: null, workspaceId: null, workspaceRootRef: null, conversationId: null }
  }
  const workspace = (event.payload as { workspace?: { id?: unknown; rootRef?: unknown; conversationId?: unknown } })?.workspace
  return {
    startedAt: event.ts,
    workspaceId: typeof workspace?.id === "string" && workspace.id ? workspace.id : null,
    workspaceRootRef: typeof workspace?.rootRef === "string" && workspace.rootRef ? workspace.rootRef : null,
    conversationId: typeof workspace?.conversationId === "string" && workspace.conversationId
      ? workspace.conversationId
      : null,
  }
}

/**
 * Appends one already-committed event to an index in place.
 *
 * The append path has just written the line and just built its audit entry, so
 * it knows the position and the MAC without reading anything. Re-walking the
 * journal to learn what it already knows is exactly the cost this module
 * exists to remove. The frontier moves by one; nothing else is touched.
 */
export function recordCodevalancheAgentDurableEventLogIndexAppend(input: {
  index: CodevalancheAgentDurableEventLogIndex
  event: CodevalancheAgentEvent
  byteOffset: number
  byteLength: number
  lastMac: string
  committedVersion: string | null
  eventsBytes: number
  auditBytes: number
}): void {
  const index = input.index
  let entry = index.runs.get(input.event.runId)
  if (!entry) {
    entry = { runId: input.event.runId, byteOffsets: [], byteLengths: [], seqs: [], lineNumbers: [] }
    index.runs.set(input.event.runId, entry)
    index.runIds.push(input.event.runId)
  }
  entry.byteOffsets.push(input.byteOffset)
  entry.byteLengths.push(input.byteLength)
  entry.seqs.push(input.event.seq)
  entry.lineNumbers.push(index.frontier.verifiedLineCount + 1)
  recordCodevalancheAgentDurableRunSummaryEvent(
    index.summaries,
    input.event,
    index.frontier.verifiedLineCount + 1,
  )
  foldCodevalancheAgentDurableIdCounters(index.idCounters, input.event)
  index.frontier = {
    verifiedLineCount: index.frontier.verifiedLineCount + 1,
    lastMac: input.lastMac,
    eventsBytes: input.eventsBytes,
    auditBytes: input.auditBytes,
  }
  index.totalEventCount += 1
  index.committedVersion = input.committedVersion
  index.approximateBytes += CODEVALANCHE_AGENT_DURABLE_EVENT_LOG_INDEX_BYTES_PER_EVENT
}

/**
 * Reads the events an index points at, and only those.
 *
 * The spans came from a verified walk, so what comes back is the journal's own
 * bytes for lines that passed the chain. Parsing is the only check applied
 * here, and a failure is a refusal: the index said there was an event at that
 * position, and there is not.
 *
 * A LIMIT IS HONOURED BEFORE THE LOCATORS ARE MATERIALISED (mandate 12.3, lot
 * D13). This used to push every matching position of every matching run into
 * one array and sort it by line number, and only then slice -- so a `limit: 1`
 * over the owner's journal built and sorted 121491 locator objects to answer
 * with one. Each run's positions are recorded in append order, which IS line
 * order, so the journal-wide order is a MERGE of already-ordered runs rather
 * than a sort of their union: the window is taken from that merge and nothing
 * outside it is ever materialised. `total` is still the full count of matches,
 * because a caller that asked for a page has to be told what it did not get --
 * but counting is arithmetic over the recorded lengths, not an allocation per
 * event.
 */
export function readCodevalancheAgentDurableEventLogIndexedEvents(input: {
  index: CodevalancheAgentDurableEventLogIndex
  runId?: string
  /** Only events with `seq` greater than this. Narrows; never widens. */
  afterSeq?: number
  /** At most this many, from the start of the narrowed set. Narrows; never widens. */
  limit?: number
}): CodevalancheAgentDurableEventLogIndexedRead {
  const entries = input.runId === undefined
    ? input.index.runIds.map((runId) => input.index.runs.get(runId) as CodevalancheAgentDurableEventLogRunIndexEntry)
    : [input.index.runs.get(input.runId)].filter(Boolean) as CodevalancheAgentDurableEventLogRunIndexEntry[]
  const total = countCodevalancheAgentDurableEventLogIndexMatches(entries, input.afterSeq)
  const want = input.limit === undefined ? total : Math.min(total, Math.max(0, input.limit))
  const window = selectCodevalancheAgentDurableEventLogIndexSpans(entries, input.afterSeq, want)
  const lines = readCodevalancheAgentDurableEventLogLineSpans({
    filePath: input.index.eventsPath,
    spans: window,
  })
  const events = lines.map((line, position) =>
    parseCodevalancheAgentEventLine(line, (window[position] as { lineNumber: number }).lineNumber))
  return { events, total, truncated: window.length < total }
}

function countCodevalancheAgentDurableEventLogIndexMatches(
  entries: readonly CodevalancheAgentDurableEventLogRunIndexEntry[],
  afterSeq: number | undefined,
): number {
  let total = 0
  for (const entry of entries) {
    if (afterSeq === undefined) {
      total += entry.lineNumbers.length
      continue
    }
    for (let position = 0; position < entry.seqs.length; position += 1) {
      if ((entry.seqs[position] as number) > afterSeq) total += 1
    }
  }
  return total
}

/**
 * The first `want` locators in JOURNAL order, merged from the runs.
 *
 * A run's `lineNumbers` are strictly increasing -- the build walk records them
 * in line order and the append path pushes `verifiedLineCount + 1` -- so the
 * smallest unconsumed line number across the runs is the next one globally. A
 * binary heap over one cursor per run answers that in O(want log runs), which
 * is never worse than sorting the union and is dramatically better for the
 * small windows the history and the queued-run receipt ask for.
 */
function selectCodevalancheAgentDurableEventLogIndexSpans(
  entries: readonly CodevalancheAgentDurableEventLogRunIndexEntry[],
  afterSeq: number | undefined,
  want: number,
): { byteOffset: number; byteLength: number; lineNumber: number }[] {
  const picked: { byteOffset: number; byteLength: number; lineNumber: number }[] = []
  if (want <= 0) return picked
  const matches = (entry: CodevalancheAgentDurableEventLogRunIndexEntry, position: number) =>
    afterSeq === undefined || (entry.seqs[position] as number) > afterSeq
  const advance = (entry: CodevalancheAgentDurableEventLogRunIndexEntry, from: number) => {
    let position = from
    while (position < entry.lineNumbers.length && !matches(entry, position)) position += 1
    return position
  }
  const take = (entry: CodevalancheAgentDurableEventLogRunIndexEntry, position: number) => {
    picked.push({
      byteOffset: entry.byteOffsets[position] as number,
      byteLength: entry.byteLengths[position] as number,
      lineNumber: entry.lineNumbers[position] as number,
    })
  }

  // One run is the common case -- every per-run read -- and its own order is
  // already the journal's. No heap, no merge, no comparison.
  if (entries.length === 1) {
    const entry = entries[0] as CodevalancheAgentDurableEventLogRunIndexEntry
    let position = advance(entry, 0)
    while (picked.length < want && position < entry.lineNumbers.length) {
      take(entry, position)
      position = advance(entry, position + 1)
    }
    return picked
  }

  const cursors: { entry: CodevalancheAgentDurableEventLogRunIndexEntry; position: number }[] = []
  for (const entry of entries) {
    const position = advance(entry, 0)
    if (position < entry.lineNumbers.length) cursors.push({ entry, position })
  }
  const heap: number[] = []
  const lineAt = (cursorIndex: number) => {
    const cursor = cursors[cursorIndex] as { entry: CodevalancheAgentDurableEventLogRunIndexEntry; position: number }
    return cursor.entry.lineNumbers[cursor.position] as number
  }
  const swap = (left: number, right: number) => {
    const carried = heap[left] as number
    heap[left] = heap[right] as number
    heap[right] = carried
  }
  const siftUp = (start: number) => {
    let node = start
    while (node > 0) {
      const parent = (node - 1) >> 1
      if (lineAt(heap[parent] as number) <= lineAt(heap[node] as number)) break
      swap(parent, node)
      node = parent
    }
  }
  const siftDown = (start: number) => {
    let node = start
    for (;;) {
      const left = node * 2 + 1
      const right = left + 1
      let smallest = node
      if (left < heap.length && lineAt(heap[left] as number) < lineAt(heap[smallest] as number)) smallest = left
      if (right < heap.length && lineAt(heap[right] as number) < lineAt(heap[smallest] as number)) smallest = right
      if (smallest === node) break
      swap(smallest, node)
      node = smallest
    }
  }
  for (let cursorIndex = 0; cursorIndex < cursors.length; cursorIndex += 1) {
    heap.push(cursorIndex)
    siftUp(heap.length - 1)
  }
  while (picked.length < want && heap.length > 0) {
    const cursorIndex = heap[0] as number
    const cursor = cursors[cursorIndex] as { entry: CodevalancheAgentDurableEventLogRunIndexEntry; position: number }
    take(cursor.entry, cursor.position)
    cursor.position = advance(cursor.entry, cursor.position + 1)
    if (cursor.position < cursor.entry.lineNumbers.length) {
      siftDown(0)
    } else {
      const last = heap.pop() as number
      if (heap.length > 0) {
        heap[0] = last
        siftDown(0)
      }
    }
  }
  return picked
}

export type CodevalancheAgentDurableEventLogIndexedRead = {
  events: CodevalancheAgentEvent[]
  /** How many events matched before any limit was applied. */
  total: number
  truncated: boolean
}

/**
 * FORTY bytes per event: four pointer-width small-integer array slots on x64
 * plus the map overhead amortised across a run. It is an ESTIMATE and labelled
 * as one: the resident budget needs a number it can add up cheaply on every
 * append, not a heap snapshot.
 *
 * The prose used to say "nine bytes per event" beside a constant of 40 (units
 * audit, P2 2026-09-12). The constant was and is the enforced figure; only the
 * sentence was wrong, and a comment that names a different number than the
 * constant it documents is how a budget stops being checkable.
 */
export const CODEVALANCHE_AGENT_DURABLE_EVENT_LOG_INDEX_BYTES_PER_EVENT = 40

function estimateCodevalancheAgentDurableEventLogIndexBytes(
  runs: Map<string, CodevalancheAgentDurableEventLogRunIndexEntry>,
): number {
  let bytes = 0
  for (const entry of runs.values()) {
    bytes += entry.runId.length * 2 + 64
    bytes += entry.lineNumbers.length * CODEVALANCHE_AGENT_DURABLE_EVENT_LOG_INDEX_BYTES_PER_EVENT
  }
  return bytes
}

function countJsonlLines(filePath: string, chunkBytes?: number, maxBytes?: number): number {
  return scanCodevalancheAgentDurableEventLogJsonl({
    filePath,
    ...(chunkBytes === undefined ? {} : { chunkBytes }),
    ...(maxBytes === undefined ? {} : { maxBytes }),
    visit: () => undefined,
  }).lineCount
}

function readAuditLines(filePath: string, chunkBytes?: number, maxBytes?: number): string[] {
  const lines: string[] = []
  scanCodevalancheAgentDurableEventLogJsonl({
    filePath,
    ...(chunkBytes === undefined ? {} : { chunkBytes }),
    ...(maxBytes === undefined ? {} : { maxBytes }),
    visit: (line) => { lines.push(line.text) },
  })
  return lines
}

export function parseCodevalancheAgentDurableAuditLine(line: string, lineNumber: number): CodevalancheAgentDurableEventAuditEntry {
  try {
    const parsed = JSON.parse(line) as CodevalancheAgentDurableEventAuditEntry
    if (parsed.v !== 1) throw new Error("unsupported_audit_version")
    if (parsed.algorithm !== "hmac-sha256") throw new Error("unsupported_audit_algorithm")
    if (!parsed.mac || !parsed.eventHash || !parsed.keyId) throw new Error("missing_audit_fields")
    return parsed
  } catch {
    throw new Error(`invalid_codevalanche_agent_event_audit_jsonl_line:${lineNumber}`)
  }
}

export function signCodevalancheAgentDurableAuditEntry(entry: CodevalancheAgentDurableEventAuditEntry, secret: string): string {
  const { mac: _mac, ...unsigned } = entry
  void _mac
  return createHmac("sha256", secret).update(stableStringify(unsigned)).digest("hex")
}

function mismatchVerification(input: {
  linesTotal: number
  auditLinesTotal: number
  lineNumber: number
  lastMac: string | null
  reason: string
}): CodevalancheAgentDurableEventAuditVerification {
  return {
    mode: "local_hmac_sha256",
    ok: false,
    verified: false,
    eventCount: Math.max(0, input.lineNumber - 1),
    signedEventCount: input.auditLinesTotal,
    lastMac: input.lastMac,
    reason: input.reason,
    state: "chain-mismatch",
    totalCount: input.linesTotal,
    firstInvalidLine: input.lineNumber,
  }
}

/** The walk's anchor check, shared with the tail extension. */
export function verifyAnchor(
  paths: CodevalancheAgentDurableEventLogPaths,
): { state: "anchor-mismatch" | "rollback-detected"; reason: string } | null {
  let head: CodevalancheAgentDurableEventLogHead
  let anchor: CodevalancheAgentDurableEventLogHead
  try {
    head = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ paths.headPath, "utf8")) as CodevalancheAgentDurableEventLogHead
    anchor = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ paths.anchorPath, "utf8")) as CodevalancheAgentDurableEventLogHead
  } catch {
    return { state: "anchor-mismatch", reason: "codevalanche_agent_event_log_anchor_invalid_json" }
  }
  if (stableStringify(anchor) === stableStringify(head)) return null
  if (Number.isInteger(anchor.eventCount) && Number.isInteger(head.eventCount) && anchor.eventCount > head.eventCount) {
    return { state: "rollback-detected", reason: `codevalanche_agent_event_log_rollback_detected:${anchor.eventCount}:${head.eventCount}` }
  }
  return { state: "anchor-mismatch", reason: "codevalanche_agent_event_log_anchor_head_mismatch" }
}

/** The walk's head check, shared with the tail extension. */
export function verifyHead(input: {
  paths: CodevalancheAgentDurableEventLogPaths
  audit: CodevalancheAgentDurableEventLogAuditManifest
  secret: string
  eventCount: number
  lastMac: string | null
  /** Lot G — G2 (REL-01): check this head and its own byte bounds instead of the head file and the file sizes. */
  committedPrefix?: CodevalancheAgentDurableEventLogHead
}): string | null {
  let head: CodevalancheAgentDurableEventLogHead
  if (input.committedPrefix) {
    head = input.committedPrefix
  } else {
    try {
      head = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ input.paths.headPath, "utf8")) as CodevalancheAgentDurableEventLogHead
    } catch {
      return "codevalanche_agent_event_log_head_invalid_json"
    }
  }
  const expectedKeys = ["v", "logId", "algorithm", "keyId", "eventCount", "lastMac", "eventsBytes", "auditBytes", "mac"]
  const actualKeys = Object.keys(head as unknown as Record<string, unknown>).sort()
  const sortedExpected = [...expectedKeys].sort()
  if (actualKeys.length !== sortedExpected.length || actualKeys.some((key, index) => key !== sortedExpected[index])) {
    return "codevalanche_agent_event_log_head_invalid_shape"
  }
  if (head.v !== 1) return "codevalanche_agent_event_log_head_version_mismatch"
  if (head.logId !== input.audit.logId) return "codevalanche_agent_event_log_head_log_id_mismatch"
  if (head.algorithm !== input.audit.algorithm) return "codevalanche_agent_event_log_head_algorithm_mismatch"
  if (head.keyId !== input.audit.keyId) return "codevalanche_agent_event_log_head_key_mismatch"
  if (head.eventCount !== input.eventCount) return "codevalanche_agent_event_log_head_count_mismatch"
  if (head.lastMac !== input.lastMac) return "codevalanche_agent_event_log_head_last_mac_mismatch"
  // A committed-prefix walk read exactly `eventsBytes`/`auditBytes` of each
  // file (recovery checked both files hold at least that much), so those ARE
  // the sizes it verified; the chain, the count and the MAC below are the proof.
  const verifiedEventsBytes = input.committedPrefix ? input.committedPrefix.eventsBytes : fileSizeOrZero(input.paths.eventsPath)
  const verifiedAuditBytes = input.committedPrefix ? input.committedPrefix.auditBytes : fileSizeOrZero(input.paths.auditPath)
  if (head.eventsBytes !== verifiedEventsBytes) return "codevalanche_agent_event_log_head_events_size_mismatch"
  if (head.auditBytes !== verifiedAuditBytes) return "codevalanche_agent_event_log_head_audit_size_mismatch"
  const { mac, ...unsigned } = head
  const expectedMac = createHmac("sha256", input.secret).update(stableStringify(unsigned)).digest("hex")
  if (!/^[a-f0-9]{64}$/.test(mac) || !timingSafeEqual(Buffer.from(expectedMac, "hex"), Buffer.from(mac, "hex"))) {
    return "codevalanche_agent_event_log_head_mac_mismatch"
  }
  return null
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`
  if (!value || typeof value !== "object") return JSON.stringify(value)
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`
}
