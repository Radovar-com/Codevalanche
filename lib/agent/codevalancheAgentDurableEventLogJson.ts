import { z } from "zod"
import { isRecord } from "../isRecord.ts"
import type { CodevalancheAgentDurableEventAuditEntry, CodevalancheAgentDurableEventLogHead } from "./codevalancheAgentDurableEventLog.ts"
import type {
  CodevalancheAgentJournalArchiveIndex,
  CodevalancheAgentJournalArchiveMember,
  CodevalancheAgentJournalArchiveRecord,
} from "./codevalancheAgentDurableEventLogArchive.ts"
import type { CodevalancheAgentDurableEventLogArchiveLedger } from "./codevalancheAgentDurableEventLogArchiveLedger.ts"
import type { CodevalancheAgentJournalCompactionBackup } from "./codevalancheAgentDurableEventLogCompactionRecovery.ts"
import { parseCodevalancheAgentEventLine } from "./codevalancheAgentDurableEventLogFileUtils.ts"

// Wire shape only. Keep signed records intact, including extension fields.
// Callers still verify the bytes, chain, ledger and committed prefix.
function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function positive(value: unknown): value is number {
  return count(value) && value > 0
}

function isHead(value: unknown): value is CodevalancheAgentDurableEventLogHead {
  return isRecord(value) && value.v === 1 && value.algorithm === "hmac-sha256"
    && text(value.logId) && text(value.keyId) && text(value.mac)
    && count(value.eventCount) && count(value.eventsBytes) && count(value.auditBytes)
    && (value.lastMac === null || text(value.lastMac))
}

const journalHead = z.custom<CodevalancheAgentDurableEventLogHead>(isHead)

export function parseJournalHead(raw: string): CodevalancheAgentDurableEventLogHead {
  const result = journalHead.safeParse(JSON.parse(raw))
  if (!result.success) throw new Error("codevalanche_agent_event_log_head_invalid_shape")
  return result.data
}

function isAuditEntry(value: unknown): value is CodevalancheAgentDurableEventAuditEntry {
  return isRecord(value) && value.v === 1 && value.algorithm === "hmac-sha256"
    && positive(value.line) && text(value.runId) && positive(value.seq)
    && text(value.keyId) && text(value.eventHash) && text(value.mac)
    && (value.previousMac === null || text(value.previousMac))
}

const auditEntry = z.custom<CodevalancheAgentDurableEventAuditEntry>(isAuditEntry)

export function parseCodevalancheAgentDurableAuditLine(line: string, lineNumber: number): CodevalancheAgentDurableEventAuditEntry {
  try {
    return auditEntry.parse(JSON.parse(line))
  } catch {
    throw new Error(`invalid_codevalanche_agent_event_audit_jsonl_line:${lineNumber}`)
  }
}

const hashRow = z.object({ line: z.int().positive(), eventHash: z.string() })

export function parseJournalAuditHash(raw: string, lineNumber: number): string {
  const entry = hashRow.safeParse(JSON.parse(raw))
  if (entry.success && entry.data.line === lineNumber) {
    const hash = /^sha256:([a-f0-9]{64})$/.exec(entry.data.eventHash)?.[1]
    if (hash) return hash
  }
  throw new Error(`codevalanche_agent_journal_compaction_audit_unreadable:${lineNumber}`)
}

const backupDocument = z.looseObject({
  format: z.literal("codevalanche.journal-compaction-backup.v1"),
  state: z.enum(["prepared", "committed"]),
  logId: z.string().min(1), createdAt: z.string().min(1), updatedAt: z.string().min(1),
  eventCount: z.int().nonnegative(), eventsBytes: z.int().nonnegative(), auditBytes: z.int().nonnegative(),
  eventsSha256: z.string().min(1), anchorPath: z.string().min(1), hadLedger: z.boolean(),
  retained: z.string().optional(), restore: z.string(),
})

export function parseJournalBackup(raw: string): CodevalancheAgentJournalCompactionBackup {
  const result = backupDocument.safeParse(JSON.parse(raw))
  if (result.success) return result.data
  if (result.error.issues.some(issue => !issue.path.length || issue.path[0] === "format")) {
    throw new Error("codevalanche_agent_journal_backup_format_unknown")
  }
  throw new Error("codevalanche_agent_journal_backup_invalid")
}

const pacing = z.object({
  format: z.literal("codevalanche.journal-compaction-state.v1"),
  checkedAtMs: z.number(), eventsBytes: z.int().nonnegative(), outcome: z.string(), reason: z.string(),
})
export type PacingState = z.infer<typeof pacing>

export function parseJournalPacing(raw: string): PacingState | null {
  const result = pacing.safeParse(JSON.parse(raw))
  return result.success ? result.data : null
}

function isMember(value: unknown): value is CodevalancheAgentJournalArchiveMember {
  return isRecord(value) && count(value.offset) && positive(value.bytes)
    && positive(value.firstLine) && positive(value.lastLine) && positive(value.records)
    && value.records <= value.lastLine - value.firstLine + 1
    && Array.isArray(value.runIds) && value.runIds.length > 0 && value.runIds.length <= value.records
    && value.runIds.every(text) && new Set(value.runIds).size === value.runIds.length
}

function isArchiveIndex(value: unknown): value is CodevalancheAgentJournalArchiveIndex {
  if (!isRecord(value) || value.format !== "codevalanche.journal-archive-index.v1"
    || !text(value.passId) || !text(value.archive) || !text(value.sha256)
    || !count(value.records) || !count(value.bytes) || !Array.isArray(value.members)) return false
  let bytes = 0, records = 0, lastLine = 0
  for (const member of value.members) {
    if (!isMember(member) || member.offset !== bytes || member.firstLine <= lastLine) return false
    bytes += member.bytes
    records += member.records
    lastLine = member.lastLine
  }
  return value.bytes === bytes && value.records === records
}

const archiveIndex = z.custom<CodevalancheAgentJournalArchiveIndex>(isArchiveIndex)

export function parseJournalArchiveIndex(
  raw: string,
  pass: CodevalancheAgentDurableEventLogArchiveLedger["passes"][number],
): CodevalancheAgentJournalArchiveIndex {
  const index = archiveIndex.safeParse(JSON.parse(raw)).data
  if (!index || index.passId !== pass.id || index.sha256 !== pass.archiveSha256
    || index.archive !== pass.archive || index.records !== pass.records || index.bytes !== pass.archiveBytes) {
    throw new Error("codevalanche_agent_journal_archive_index_mismatch")
  }
  return index
}

const recordHeader = z.object({
  n: z.int().positive(), s: z.int().positive(), r: z.string().min(1), h: z.string().min(1),
  m: z.union([z.literal(0), z.literal(1)]).optional(),
})

function parseCodevalancheAgentJournalArchiveRecord(text: string): CodevalancheAgentJournalArchiveRecord {
  const marker = text.indexOf(",\"event\":")
  const head = marker >= 0 && text.endsWith("}")
    ? recordHeader.safeParse(JSON.parse(`${text.slice(0, marker)}}`)).data : undefined
  if (!head) throw new Error("codevalanche_agent_journal_archive_record_invalid")
  const line = text.slice(marker + ",\"event\":".length, -1)
  const event = parseCodevalancheAgentEventLine(line, head.n)
  if (head.r !== event.runId || head.s !== event.seq) throw new Error("codevalanche_agent_journal_archive_record_invalid")
  return { lineNumber: head.n, runId: head.r, seq: head.s, originalHash: head.h, masked: head.m === 1, line, event }
}

export function parseJournalArchiveMember(raw: string, member: CodevalancheAgentJournalArchiveMember): CodevalancheAgentJournalArchiveRecord[] {
  const records = raw.split("\n").filter(Boolean).map(parseCodevalancheAgentJournalArchiveRecord)
  const runs = new Set<string>()
  let last = 0
  for (const record of records) {
    if (record.lineNumber <= last) throw new Error("codevalanche_agent_journal_archive_record_invalid")
    last = record.lineNumber
    runs.add(record.runId)
  }
  if (records.length !== member.records || records[0]?.lineNumber !== member.firstLine || last !== member.lastLine
    || runs.size !== member.runIds.length || !member.runIds.every(id => runs.has(id))) {
    throw new Error("codevalanche_agent_journal_archive_index_mismatch")
  }
  return records
}
