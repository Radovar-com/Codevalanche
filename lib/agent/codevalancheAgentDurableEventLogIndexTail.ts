import { createHash } from "node:crypto"
import fs from "node:fs"

import { readCodevalancheAgentDurableEventLogAuditSecret } from "./codevalancheAgentDurableEventLogAudit.ts"
import { parseCodevalancheAgentEventLine } from "./codevalancheAgentDurableEventLogFileUtils.ts"
import {
  parseCodevalancheAgentDurableAuditLine,
  recordCodevalancheAgentDurableEventLogIndexAppend,
  signCodevalancheAgentDurableAuditEntry,
  verifyAnchor,
  verifyHead,
  type CodevalancheAgentDurableEventLogIndex,
} from "./codevalancheAgentDurableEventLogIndex.ts"
import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"
import type {
  CodevalancheAgentDurableEventAuditEntry,
  CodevalancheAgentDurableEventLogManifest,
  CodevalancheAgentDurableEventLogPaths,
} from "./codevalancheAgentDurableEventLog.ts"

/**
 * The lines another process appended since `index` was verified, verified
 * here and recorded in place -- or null, and the caller walks the whole chain.
 *
 * 21 Oct 2026, Projects on the owner's 413 MB journal: every append by the
 * journal writer process moved the version, so the sidecar's next read paid a
 * full synchronous walk (~5 s each, several per coordinator tool call) and the
 * native run lost its tool answers while the event loop was blocked.
 *
 * Only a journal that GREW is extended: the same log, the same two files (dev
 * and inode), the same archive ledger, both files still at least as long as
 * the frontier, which ends on a line boundary. Each new line passes exactly
 * the checks the walk applies, chained from the frontier's MAC, and the head
 * and anchor are then checked as the walk checks them. Nothing is recorded
 * until every new line and the head have passed.
 */
export function extendCodevalancheAgentDurableEventLogIndexTail(input: {
  paths: CodevalancheAgentDurableEventLogPaths
  manifest: CodevalancheAgentDurableEventLogManifest
  index: CodevalancheAgentDurableEventLogIndex
  /** The committed version the files have now, taken under the caller's read lock. */
  committedVersion: string
}): CodevalancheAgentEvent[] | null {
  const audit = input.manifest.audit
  const index = input.index
  if (!audit || !index.committedVersion || index.logId !== (audit.logId || null)) return null
  const before = index.committedVersion.split("\u0000")
  const after = input.committedVersion.split("\u0000")
  // [head, anchor, events, audit] plus the ledger when one exists: a compaction
  // rewrites the ledger, so any change there is a whole walk.
  if (before.length !== after.length || before.length < 4 || before[4] !== after[4]) return null
  const sameFile = (was: string | undefined, now: string | undefined) => {
    const a = was?.split(":"), b = now?.split(":")
    return !!a && !!b && a.length === 5 && b.length === 5 && a[3] === b[3] && a[4] === b[4]
  }
  if (!sameFile(before[2], after[2]) || !sameFile(before[3], after[3])) return null
  const eventsSize = Number(after[2]!.split(":")[0]), auditSize = Number(after[3]!.split(":")[0])
  const { eventsBytes, auditBytes } = index.frontier
  if (!(eventsSize > eventsBytes) || !(auditSize > auditBytes)) return null
  const events = readTailBytes(input.paths.eventsPath, eventsBytes, eventsSize)
  const audits = readTailBytes(input.paths.auditPath, auditBytes, auditSize)
  if (!events || !audits) return null
  const eventLines = splitCompleteLines(events), auditLines = splitCompleteLines(audits)
  if (!eventLines || !auditLines || eventLines.length !== auditLines.length || eventLines.length === 0) return null

  const secret = readCodevalancheAgentDurableEventLogAuditSecret(input.paths, input.manifest, audit.keyId)
  const accepted: { event: CodevalancheAgentEvent; offset: number; length: number; mac: string; auditEnd: number }[] = []
  let previousMac = index.frontier.lastMac
  let lineNumber = index.frontier.verifiedLineCount
  let offset = eventsBytes, auditOffset = auditBytes
  for (let i = 0; i < eventLines.length; i += 1) {
    lineNumber += 1
    const text = eventLines[i]!, auditText = auditLines[i]!
    let event: CodevalancheAgentEvent
    let entry: CodevalancheAgentDurableEventAuditEntry
    try {
      event = parseCodevalancheAgentEventLine(text, lineNumber)
      entry = parseCodevalancheAgentDurableAuditLine(auditText, lineNumber)
    } catch {
      return null
    }
    const eventHash = `sha256:${createHash("sha256").update(text).digest("hex")}`
    if (entry.line !== lineNumber || entry.runId !== event.runId || entry.seq !== event.seq
      || entry.algorithm !== audit.algorithm || entry.keyId !== audit.keyId || entry.eventHash !== eventHash
      || entry.previousMac !== previousMac || entry.mac !== signCodevalancheAgentDurableAuditEntry(entry, secret)) return null
    const length = Buffer.byteLength(text, "utf8")
    auditOffset += Buffer.byteLength(auditText, "utf8") + 1
    accepted.push({ event, offset, length, mac: entry.mac, auditEnd: auditOffset })
    offset += length + 1
    previousMac = entry.mac
  }
  if (verifyAnchor(input.paths)) return null
  if (verifyHead({ paths: input.paths, audit, secret, eventCount: lineNumber, lastMac: previousMac })) return null
  for (const line of accepted) {
    recordCodevalancheAgentDurableEventLogIndexAppend({
      index, event: line.event, byteOffset: line.offset, byteLength: line.length, lastMac: line.mac,
      committedVersion: input.committedVersion, eventsBytes: line.offset + line.length + 1, auditBytes: line.auditEnd,
    })
  }
  return accepted.map(line => line.event)
}

function readTailBytes(filePath: string, from: number, to: number): Buffer | null {
  const handle = fs.openSync(/*turbopackIgnore: true*/ filePath, "r")
  try {
    // The frontier must end a line: the byte before it is the last newline the walk saw.
    const start = from > 0 ? from - 1 : from
    const buffer = Buffer.allocUnsafe(to - start)
    if (fs.readSync(handle, buffer, 0, buffer.length, start) !== buffer.length) return null
    if (from > 0 && buffer[0] !== 0x0a) return null
    return from > 0 ? buffer.subarray(1) : buffer
  } finally {
    fs.closeSync(handle)
  }
}

/** Whole lines only: a tail that does not end in a newline is not committed. */
function splitCompleteLines(buffer: Buffer): string[] | null {
  if (buffer.length === 0 || buffer[buffer.length - 1] !== 0x0a) return null
  const lines = buffer.subarray(0, buffer.length - 1).toString("utf8").split("\n")
  return lines.some(line => line.length === 0 || line.endsWith("\r")) ? null : lines
}
