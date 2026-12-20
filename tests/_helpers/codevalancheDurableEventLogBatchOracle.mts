/**
 * Lot G — G2 (REL-01): the WHOLE-FILE audit verifier, kept only as a test oracle.
 *
 * Until Lot G this was product code (lib/agent/codevalancheAgentDurableEventLogAudit.ts).
 * It read events.jsonl into one string, which Node 24 cannot do past 536,870,888
 * characters, and crash recovery depended on it. The product now uses only the
 * streaming verifier (verifyCodevalancheAgentDurableEventLogAuditStreaming). This
 * copy is moved here unchanged so the chunked-verification test can keep proving
 * that the streaming walk reaches exactly the verdicts this batch walk reached.
 * Never import it from product code.
 * Lot G — G3 (CT-05): one change since the move -- what an audit line's MAC
 * signs now matches the product (every field but `mac`); see
 * tests/codevalanche-agent-durable-event-log-one-audit-verifier.test.mts.
 */
import { createHash, createHmac } from "node:crypto"
import fs from "node:fs"

import { readCodevalancheAgentDurableEventLogAuditSecret } from "../../lib/agent/codevalancheAgentDurableEventLogAudit.ts"
import { fileSizeOrZero, parseCodevalancheAgentEventLine } from "../../lib/agent/codevalancheAgentDurableEventLogFileUtils.ts"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import type {
  CodevalancheAgentDurableEventAuditEntry,
  CodevalancheAgentDurableEventAuditVerification,
  CodevalancheAgentDurableEventLogHead,
  CodevalancheAgentDurableEventLogManifest,
  CodevalancheAgentDurableEventLogPaths,
} from "../../lib/agent/codevalancheAgentDurableEventLog.ts"

/** One pass, one array: the old whole-file line reader (formerly in codevalancheAgentDurableEventLogFileUtils.ts). */
export function readNonEmptyLines(filePath: string): string[] {
  const source = fs.readFileSync(/*turbopackIgnore: true*/ filePath, "utf8")
  const lines: string[] = []
  let offset = 0
  while (offset <= source.length) {
    const newlineIndex = source.indexOf("\n", offset)
    const line = source.slice(offset, newlineIndex === -1 ? source.length : newlineIndex).trim()
    if (line) lines.push(line)
    if (newlineIndex === -1) break
    offset = newlineIndex + 1
  }
  return lines
}

export function verifyCodevalancheAgentDurableEventLogAuditFromFiles(input: {
  paths: CodevalancheAgentDurableEventLogPaths
  manifest: CodevalancheAgentDurableEventLogManifest | null
  eventLines?: readonly string[]
}): CodevalancheAgentDurableEventAuditVerification {
  const eventsFileExists = fs.existsSync(/*turbopackIgnore: true*/ input.paths.eventsPath)
  let lines = input.eventLines ? [...input.eventLines] : eventsFileExists ? readNonEmptyLines(input.paths.eventsPath) : []
  if (!input.manifest?.audit) {
    return {
      mode: "legacy_unsigned",
      ok: false,
      verified: false,
      eventCount: lines.length,
      signedEventCount: 0,
      lastMac: null,
      reason: "legacy_unsigned_event_log",
      state: "legacy-unsigned",
      totalCount: lines.length,
    }
  }

  if (!eventsFileExists) {
    return buildCodevalancheAgentArtifactFailureVerification("missing-events", "codevalanche_agent_event_log_events_missing")
  }
  if (!fs.existsSync(/*turbopackIgnore: true*/ input.paths.auditPath)) {
    return buildCodevalancheAgentArtifactFailureVerification("missing-audit", "codevalanche_agent_event_log_audit_missing", lines.length)
  }
  if (!fs.existsSync(/*turbopackIgnore: true*/ input.paths.headPath)) {
    return buildCodevalancheAgentArtifactFailureVerification("missing-head", "codevalanche_agent_event_log_head_missing", lines.length)
  }
  if (!fs.existsSync(/*turbopackIgnore: true*/ input.paths.anchorPath)) {
    return buildCodevalancheAgentArtifactFailureVerification("missing-anchor", "codevalanche_agent_event_log_anchor_missing", lines.length)
  }
  const secret = readCodevalancheAgentDurableEventLogAuditSecret(input.paths, input.manifest, input.manifest.audit.keyId)
  const auditLines = readNonEmptyLines(input.paths.auditPath)
  const totalEventLineCount = lines.length
  if (auditLines.length > lines.length) {
    return buildCodevalancheAgentAuditMismatchVerification({
      linesTotal: totalEventLineCount,
      auditLinesTotal: auditLines.length,
      lineNumber: lines.length + 1,
      lastMac: null,
      reason: `codevalanche_agent_event_log_audit_count_mismatch:${auditLines.length}:${lines.length}`,
    })
  }

  let unsignedTail = false
  if (auditLines.length < lines.length) {
    lines = lines.slice(0, auditLines.length)
    unsignedTail = true
  }

  let previousMac: string | null = null
  let lastMac: string | null = null
  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1
    let event: CodevalancheAgentEvent
    let audit: CodevalancheAgentDurableEventAuditEntry
    try {
      event = parseCodevalancheAgentEventLine(lines[index] || "", lineNumber)
      audit = parseCodevalancheAgentAuditLine(auditLines[index] || "", lineNumber)
    } catch (error) {
      return buildCodevalancheAgentAuditMismatchVerification({
        linesTotal: totalEventLineCount,
        auditLinesTotal: auditLines.length,
        lineNumber,
        lastMac,
        reason: error instanceof Error ? error.message : String(error),
      })
    }

    const eventHash = hashCodevalancheAgentEventLine(lines[index] || "")
    const mismatchReason =
      audit.line !== lineNumber ? `codevalanche_agent_event_log_audit_line_mismatch:${lineNumber}` :
      audit.runId !== event.runId ? `codevalanche_agent_event_log_audit_run_mismatch:${lineNumber}` :
      audit.seq !== event.seq ? `codevalanche_agent_event_log_audit_seq_mismatch:${lineNumber}` :
      audit.algorithm !== input.manifest.audit.algorithm ? `codevalanche_agent_event_log_audit_algorithm_mismatch:${lineNumber}` :
      audit.keyId !== input.manifest.audit.keyId ? `codevalanche_agent_event_log_audit_key_mismatch:${lineNumber}` :
      audit.eventHash !== eventHash ? `codevalanche_agent_event_log_audit_event_hash_mismatch:${lineNumber}` :
      audit.previousMac !== previousMac ? `codevalanche_agent_event_log_audit_chain_mismatch:${lineNumber}` :
      audit.mac !== signCodevalancheAgentAuditEntry(unsignedCodevalancheAgentAuditEntry(audit), secret) ? `codevalanche_agent_event_log_audit_mac_mismatch:${lineNumber}` :
      null
    if (mismatchReason) {
      return buildCodevalancheAgentAuditMismatchVerification({
        linesTotal: totalEventLineCount,
        auditLinesTotal: auditLines.length,
        lineNumber,
        lastMac,
        reason: mismatchReason,
      })
    }
    previousMac = audit.mac
    lastMac = audit.mac
  }

  if (!unsignedTail) {
    const anchorFailure = verifyCodevalancheAgentDurableEventLogAnchor(input.paths)
    if (anchorFailure) {
      return {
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
      }
    }
    const headFailure = verifyCodevalancheAgentDurableEventLogHead({
      paths: input.paths,
      audit: input.manifest.audit,
      secret,
      eventCount: lines.length,
      lastMac,
    })
    if (headFailure) {
      return {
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
      }
    }
  }
  return {
    mode: "local_hmac_sha256",
    ok: !unsignedTail,
    verified: !unsignedTail,
    eventCount: lines.length,
    signedEventCount: auditLines.length,
    lastMac,
    reason: unsignedTail ? "unsigned_event_tail" : null,
    state: unsignedTail ? "unsigned-tail" : "clean",
    totalCount: totalEventLineCount,
    ...(unsignedTail ? { firstInvalidLine: auditLines.length + 1 } : {}),
  }
}

function buildCodevalancheAgentArtifactFailureVerification(
  state: "missing-events" | "missing-audit" | "missing-head" | "missing-anchor",
  reason: string,
  totalCount = 0,
): CodevalancheAgentDurableEventAuditVerification {
  return {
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
  }
}

function verifyCodevalancheAgentDurableEventLogAnchor(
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

function verifyCodevalancheAgentDurableEventLogHead(input: {
  paths: CodevalancheAgentDurableEventLogPaths
  audit: CodevalancheAgentDurableEventLogAuditManifest
  secret: string
  eventCount: number
  lastMac: string | null
}): string | null {
  let head: CodevalancheAgentDurableEventLogHead
  try {
    head = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ input.paths.headPath, "utf8")) as CodevalancheAgentDurableEventLogHead
  } catch {
    return "codevalanche_agent_event_log_head_invalid_json"
  }
  if (!hasExactKeys(head as unknown as Record<string, unknown>, [
    "v", "logId", "algorithm", "keyId", "eventCount", "lastMac", "eventsBytes", "auditBytes", "mac",
  ])) return "codevalanche_agent_event_log_head_invalid_shape"
  if (head.v !== 1) return "codevalanche_agent_event_log_head_version_mismatch"
  if (head.logId !== input.audit.logId) return "codevalanche_agent_event_log_head_log_id_mismatch"
  if (head.algorithm !== input.audit.algorithm) return "codevalanche_agent_event_log_head_algorithm_mismatch"
  if (head.keyId !== input.audit.keyId) return "codevalanche_agent_event_log_head_key_mismatch"
  if (head.eventCount !== input.eventCount) return "codevalanche_agent_event_log_head_count_mismatch"
  if (head.lastMac !== input.lastMac) return "codevalanche_agent_event_log_head_last_mac_mismatch"
  if (head.eventsBytes !== fileSizeOrZero(input.paths.eventsPath)) return "codevalanche_agent_event_log_head_events_size_mismatch"
  if (head.auditBytes !== fileSizeOrZero(input.paths.auditPath)) return "codevalanche_agent_event_log_head_audit_size_mismatch"
  if (head.mac !== signCodevalancheAgentAuditHead(unsignedCodevalancheAgentAuditHead(head), input.secret)) {
    return "codevalanche_agent_event_log_head_mac_mismatch"
  }
  return null
}

function buildCodevalancheAgentAuditMismatchVerification(input: {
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

function parseCodevalancheAgentAuditLine(line: string, lineNumber: number): CodevalancheAgentDurableEventAuditEntry {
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

// Lot G — G3 (CT-05): the MAC covers every field of the line but itself, as in
// the product's streaming walk (`signCodevalancheAgentDurableAuditEntry`). This
// copy signed eight named fields, so a key nobody signed passed here and was
// refused by the product, and a field a newer writer signed failed here only.
function unsignedCodevalancheAgentAuditEntry(entry: CodevalancheAgentDurableEventAuditEntry): Omit<CodevalancheAgentDurableEventAuditEntry, "mac"> {
  const { mac: _mac, ...unsigned } = entry
  void _mac
  return unsigned
}

function signCodevalancheAgentAuditEntry(entry: Omit<CodevalancheAgentDurableEventAuditEntry, "mac">, secret: string): string {
  return createHmac("sha256", secret).update(stableStringify(entry)).digest("hex")
}

function unsignedCodevalancheAgentAuditHead(
  head: CodevalancheAgentDurableEventLogHead,
): Omit<CodevalancheAgentDurableEventLogHead, "mac"> {
  const { mac: _mac, ...unsigned } = head
  return unsigned
}

function signCodevalancheAgentAuditHead(
  head: Omit<CodevalancheAgentDurableEventLogHead, "mac">,
  secret: string,
): string {
  return createHmac("sha256", secret).update(stableStringify(head)).digest("hex")
}

function hashCodevalancheAgentEventLine(line: string): string {
  return `sha256:${hashText(line)}`
}

function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`
  if (!value || typeof value !== "object") return JSON.stringify(value)
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort()
  const sortedExpected = [...expected].sort()
  return actual.length === sortedExpected.length
    && actual.every((key, index) => key === sortedExpected[index])
}
