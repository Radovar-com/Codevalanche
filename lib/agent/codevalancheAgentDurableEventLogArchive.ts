import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import zlib from "node:zlib"

import { openScratchFileSync, writeToDescriptorSync } from "../../desktop/bridge/durable-file-io.mjs"

import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"
import {
  parseCodevalancheAgentDurableEventLogArchiveLedger,
  readCodevalancheAgentDurableEventLogArchiveLedgerRaw,
} from "./codevalancheAgentDurableEventLogArchiveLedger.ts"
import { readCodevalancheAgentDurableEventLogAuditSecret } from "./codevalancheAgentDurableEventLogAudit.ts"
import { readCodevalancheAgentDurableEventLogManifestAtPaths } from "./codevalancheAgentDurableEventLogInitialization.ts"
import { containedUnderJournalRoot } from "./codevalancheAgentDurableEventLogCompactionRecovery.ts"
import type { CodevalancheAgentDurableEventLogPaths } from "./codevalancheAgentDurableEventLog.ts"

/**
 * A (owner, 12 Oct 2026): the compressed archive an archive compaction moves
 * old raw output into, and the reader that reopens it.
 *
 * FORMAT. `archive/<pass>.jsonl.gz` is a sequence of independent gzip members of
 * at most ~4 MiB of JSONL each (any gzip tool reads the whole file as one
 * stream); `archive/<pass>.index.json` names, per member, its byte range, its
 * journal lines and the runs it holds, so one run is reopened by inflating only
 * the members that hold it. A record is
 *
 *     {"n":<journal line>,"r":"<runId>","s":<seq>,"h":"sha256:<audit hash>","m":0|1,"event":<the original line>}
 *
 * with the original event line embedded byte for byte: for `m:0` its sha256 is
 * exactly the audit entry's hash for line `n`, which is what the round trip
 * proves. `m:1` marks a line whose secrets were masked before archiving (#142):
 * its text is the masked one and no longer hashes to the audit.
 *
 * The boot path never reads anything here. Only the reader below does, on demand.
 */

const CODEVALANCHE_AGENT_JOURNAL_ARCHIVE_DIR = "archive"
const MEMBER_BYTES = 4 * 1024 * 1024
const MAX_MEMBER_INFLATED_BYTES = 256 * 1024 * 1024

export type CodevalancheAgentJournalArchiveMember = {
  offset: number
  bytes: number
  firstLine: number
  lastLine: number
  records: number
  runIds: string[]
}

export type CodevalancheAgentJournalArchiveIndex = {
  format: "codevalanche.journal-archive-index.v1"
  passId: string
  archive: string
  members: CodevalancheAgentJournalArchiveMember[]
  records: number
  sha256: string
  bytes: number
}

export type CodevalancheAgentJournalArchiveRecord = {
  lineNumber: number
  runId: string
  seq: number
  originalHash: string
  masked: boolean
  /** The archived line, byte for byte. */
  line: string
  event: CodevalancheAgentEvent
}

export function resolveCodevalancheAgentJournalArchivePaths(rootDir: string, passId: string): { archivePath: string; indexPath: string; relative: string } {
  const directory = path.join(/*turbopackIgnore: true*/ rootDir, CODEVALANCHE_AGENT_JOURNAL_ARCHIVE_DIR)
  return {
    archivePath: path.join(/*turbopackIgnore: true*/ directory, `${passId}.jsonl.gz`),
    indexPath: path.join(/*turbopackIgnore: true*/ directory, `${passId}.index.json`),
    relative: `${CODEVALANCHE_AGENT_JOURNAL_ARCHIVE_DIR}/${passId}.jsonl.gz`,
  }
}

/**
 * Appends records as gzip members to `filePath`, a new file under the journal
 * root (re-checked there as it is created); the caller owns where it finally lives.
 */
export function createCodevalancheAgentJournalArchiveWriter(input: { rootDir: string; filePath: string; passId: string; archive: string }) {
  const handle = openScratchFileSync(/*turbopackIgnore: true*/ containedUnderJournalRoot(input.rootDir, input.filePath, true), "wx", 0o600)
  const digest = createHash("sha256")
  const members: CodevalancheAgentJournalArchiveMember[] = []
  let pending: string[] = []
  let pendingBytes = 0
  let pendingRuns = new Set<string>()
  let firstLine = 0
  let lastLine = 0
  let offset = 0
  let records = 0
  let closed = false
  const flush = () => {
    if (pending.length === 0) return
    const compressed = zlib.gzipSync(Buffer.from(pending.join(""), "utf8"), { level: 6 })
    let written = 0
    while (written < compressed.length) written += writeToDescriptorSync(handle, compressed, written, compressed.length - written)
    digest.update(compressed)
    members.push({ offset, bytes: compressed.length, firstLine, lastLine, records: pending.length, runIds: [...pendingRuns] })
    offset += compressed.length
    pending = []
    pendingBytes = 0
    pendingRuns = new Set()
  }
  return {
    add(record: { lineNumber: number; runId: string; seq: number; originalHash: string; masked: boolean; line: string }): void {
      const text = `{"n":${record.lineNumber},"r":${JSON.stringify(record.runId)},"s":${record.seq},"h":${JSON.stringify(record.originalHash)},"m":${record.masked ? 1 : 0},"event":${record.line}}\n`
      if (pending.length === 0) firstLine = record.lineNumber
      pending.push(text)
      pendingBytes += text.length
      pendingRuns.add(record.runId)
      lastLine = record.lineNumber
      records += 1
      if (pendingBytes >= MEMBER_BYTES) flush()
    },
    /** Flushes, fsyncs and closes; returns the index the reader needs. */
    finish(): CodevalancheAgentJournalArchiveIndex {
      flush()
      fs.fsyncSync(handle)
      fs.closeSync(handle)
      closed = true
      return {
        format: "codevalanche.journal-archive-index.v1",
        passId: input.passId,
        archive: input.archive,
        members,
        records,
        sha256: digest.digest("hex"),
        bytes: offset,
      }
    },
    abort(): void {
      if (!closed) {
        closed = true
        try { fs.closeSync(handle) } catch { /* the file is removed next */ }
      }
      fs.rmSync(/*turbopackIgnore: true*/ input.filePath, { force: true })
    },
  }
}

/** Reads one member's records; bounded by the member's own size, never the archive's. */
export function readCodevalancheAgentJournalArchiveMember(archivePath: string, member: CodevalancheAgentJournalArchiveMember): CodevalancheAgentJournalArchiveRecord[] {
  const handle = fs.openSync(/*turbopackIgnore: true*/ archivePath, "r")
  try {
    const compressed = Buffer.alloc(member.bytes)
    let read = 0
    while (read < member.bytes) {
      const got = fs.readSync(handle, compressed, read, member.bytes - read, member.offset + read)
      if (got === 0) throw new Error("codevalanche_agent_journal_archive_truncated")
      read += got
    }
    const text = zlib.gunzipSync(compressed, { maxOutputLength: MAX_MEMBER_INFLATED_BYTES }).toString("utf8")
    return text.split("\n").filter(Boolean).map(parseCodevalancheAgentJournalArchiveRecord)
  } finally {
    fs.closeSync(handle)
  }
}

function parseCodevalancheAgentJournalArchiveRecord(text: string): CodevalancheAgentJournalArchiveRecord {
  const marker = text.indexOf(",\"event\":")
  if (marker < 0 || !text.endsWith("}")) throw new Error("codevalanche_agent_journal_archive_record_invalid")
  const head = JSON.parse(`${text.slice(0, marker)}}`) as { n?: unknown; r?: unknown; s?: unknown; h?: unknown; m?: unknown }
  const line = text.slice(marker + ",\"event\":".length, -1)
  if (!Number.isSafeInteger(head.n) || typeof head.r !== "string" || !Number.isSafeInteger(head.s) || typeof head.h !== "string") {
    throw new Error("codevalanche_agent_journal_archive_record_invalid")
  }
  return {
    lineNumber: head.n as number,
    runId: head.r,
    seq: head.s as number,
    originalHash: head.h,
    masked: head.m === 1,
    line,
    event: JSON.parse(line) as CodevalancheAgentEvent,
  }
}

export function hashCodevalancheAgentJournalArchiveLine(line: string): string {
  return `sha256:${createHash("sha256").update(line).digest("hex")}`
}

export type CodevalancheAgentArchivedRun = {
  runId: string
  /** Archived originals by seq, from every compaction pass that archived part of this run. */
  records: CodevalancheAgentJournalArchiveRecord[]
  /** Unmasked records whose bytes still hash to the audit entry, and masked ones (which cannot). */
  verifiedRecords: number
  maskedRecords: number
}

/**
 * THE READER (minimal, on demand): every archived original of one run, from
 * every pass the journal's signed ledger names. The ledger is verified with the
 * journal's own key, each archive's index must name the archive the ledger
 * signed, and every unmasked record must still hash to the audit entry it was
 * archived under -- a record that does not is refused, not returned.
 */
export function readCodevalancheAgentArchivedRun(input: { paths: CodevalancheAgentDurableEventLogPaths; runId: string }): CodevalancheAgentArchivedRun {
  const result: CodevalancheAgentArchivedRun = { runId: input.runId, records: [], verifiedRecords: 0, maskedRecords: 0 }
  const raw = readCodevalancheAgentDurableEventLogArchiveLedgerRaw(input.paths)
  if (raw === null) return result
  const manifest = readCodevalancheAgentDurableEventLogManifestAtPaths(input.paths)
  if (!manifest.audit) return result
  const secret = readCodevalancheAgentDurableEventLogAuditSecret(input.paths, manifest, manifest.audit.keyId)
  const ledger = parseCodevalancheAgentDurableEventLogArchiveLedger({ raw, manifest, secret })
  for (const pass of ledger.passes) {
    const { archivePath, indexPath, relative } = resolveCodevalancheAgentJournalArchivePaths(input.paths.rootDir, pass.id)
    if (pass.archive !== relative) throw new Error("codevalanche_agent_journal_archive_path_mismatch")
    const index = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ indexPath, "utf8")) as CodevalancheAgentJournalArchiveIndex
    if (index.format !== "codevalanche.journal-archive-index.v1" || index.passId !== pass.id || index.sha256 !== pass.archiveSha256) {
      throw new Error("codevalanche_agent_journal_archive_index_mismatch")
    }
    for (const member of index.members) {
      if (!member.runIds.includes(input.runId)) continue
      for (const record of readCodevalancheAgentJournalArchiveMember(archivePath, member)) {
        if (record.runId !== input.runId) continue
        if (record.masked) result.maskedRecords += 1
        else if (hashCodevalancheAgentJournalArchiveLine(record.line) === record.originalHash) result.verifiedRecords += 1
        else throw new Error(`codevalanche_agent_journal_archive_record_hash_mismatch:${record.lineNumber}`)
        result.records.push(record)
      }
    }
  }
  result.records.sort((left, right) => left.seq - right.seq)
  return result
}

/**
 * A run's full history: the live journal's events with each archived stub
 * replaced by its archived original. Live events win for every seq the archive
 * does not hold; the archive is never asked for a seq the journal lacks.
 */
export function restoreCodevalancheAgentArchivedRunEvents(
  live: readonly CodevalancheAgentEvent[],
  archived: CodevalancheAgentArchivedRun,
): CodevalancheAgentEvent[] {
  if (archived.records.length === 0) return [...live]
  const bySeq = new Map(archived.records.map((record) => [record.seq, record.event]))
  return live.map((event) => {
    const original = event.runId === archived.runId ? bySeq.get(event.seq) : undefined
    return original && original.kind === event.kind ? original : event
  })
}
