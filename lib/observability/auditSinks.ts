import fs from "node:fs/promises"
import { appendFileDurable, moveEntry } from "../../desktop/bridge/durable-file-io.mjs"
import path from "node:path"
import { createHash } from "node:crypto"

import { withCodevalancheFileLockAsync } from "../agent/codevalancheFileLock.ts"
import { CodevalancheObservabilityError } from "./observabilityErrors.ts"
import { prepareContainedWriteUnderRoot } from "../codevalanche/workspace/workspaceStoreFileTree.ts"
import type { AuditEvent, AuditSink } from "./auditContract.ts"
export type { AuditSink } from "./auditContract.ts"

export { AUDIT_REDACTED_METADATA_KEYS, redactAuditMetadata } from "./auditRedaction.ts"

const CHAIN_DIRECTORY_NAME = ".audit"
const CHAIN_GENESIS_HASH =
  "0000000000000000000000000000000000000000000000000000000000000000"

/**
 * How much of a chain file's tail a COLD sink reads to recover the last hash.
 * One entry is a few hundred bytes, so this window holds hundreds of them; the
 * reader grows it (and finally falls back to the whole file) if it somehow
 * finds no complete line, so the bound is a budget, never a correctness claim.
 */
const CHAIN_TAIL_READ_BYTES = 64 * 1024

/**
 * Retention. Modelled on the update-check audit
 * (tests/updates/reference/codevalancheDesktopUpdateCheckAudit.ts), which caps one file and
 * keeps exactly ONE rotated generation beside it (`<file>.1`).
 *
 * RETENTION DELETES AUDIT HISTORY, so both bounds are deliberately generous and
 * both are overridable per sink. A month file is rotated once it passes
 * CHAIN_MAX_MONTH_BYTES, and a month is dropped once it is more than
 * CHAIN_RETAINED_MONTHS behind the month being written -- i.e. the current
 * month plus the twelve before it are always kept, which is the ordinary
 * one-year audit window. Measured 2026-09-10, the owner's largest live chain
 * was 16.8 MB and the whole profile held 48.7 MB across 8 files, so nothing in
 * the observed history would have been deleted by these defaults.
 */
const CODEVALANCHE_AUDIT_CHAIN_RETAINED_MONTHS = 12
const CODEVALANCHE_AUDIT_CHAIN_MAX_MONTH_BYTES = 16 * 1024 * 1024

/** `YYYY-MM.jsonl`, optionally the single rotated generation `YYYY-MM.jsonl.1`. */
const CHAIN_FILE_NAME_PATTERN = /^(\d{4})-(\d{2})\.jsonl(?:\.1)?$/

export interface LocalChainAuditSinkOptions {
  /** Root directory under which `<root>/<tenantId>/.audit/YYYY-MM.jsonl` lives. */
  rootDir: string
  /** Time source for filename rollover. Defaults to `() => new Date()`. */
  now?: () => Date
  /** Months of chain history kept. Defaults to CODEVALANCHE_AUDIT_CHAIN_RETAINED_MONTHS. */
  retainedMonths?: number
  /** Size at which a month rotates to `<file>.1`. Defaults to CODEVALANCHE_AUDIT_CHAIN_MAX_MONTH_BYTES. */
  maxMonthBytes?: number
}

/**
 * Local hash-chained JSONL audit sink.
 *
 * Each line is a JSON object:
 *   {
 *     "event": <AuditEvent>,
 *     "prevHash": <hex>,
 *     "currentHash": <hex>,
 *   }
 *
 * `currentHash` is `sha256(prevHash + "\n" + canonicalJson(event))`. The first
 * entry of a file uses the genesis hash. A separate verifier walks the file
 * and recomputes the chain; any tampering of an event payload or any
 * out-of-order insertion changes the chain from that line forward and is
 * detectable.
 *
 * Files roll over per month (`YYYY-MM.jsonl`). Each tenant has its own
 * subdirectory so that one tenant cannot tamper with another tenant's chain.
 */
export class LocalChainAuditSink implements AuditSink {
  readonly name = "local-chain"
  private readonly rootDir: string
  private readonly nowFn: () => Date
  private readonly retainedMonths: number
  private readonly maxMonthBytes: number

  constructor(options: LocalChainAuditSinkOptions) {
    this.rootDir = options.rootDir
    this.nowFn = options.now ?? (() => new Date())
    this.retainedMonths = Number.isInteger(options.retainedMonths) && options.retainedMonths! >= 0
      ? options.retainedMonths!
      : CODEVALANCHE_AUDIT_CHAIN_RETAINED_MONTHS
    this.maxMonthBytes = Number.isInteger(options.maxMonthBytes) && options.maxMonthBytes! > 0
      ? options.maxMonthBytes!
      : CODEVALANCHE_AUDIT_CHAIN_MAX_MONTH_BYTES
  }

  async emit(event: AuditEvent): Promise<void> {
    const tenantId = event.actor?.tenantId || "unknown"
    const file = await this.resolveFilePath(tenantId)
    await fs.mkdir(path.dirname(file), { recursive: true })
    // Retention runs once per directory per month, never on the hot path of a
    // second append into the same file, and never fails the emit: an audit
    // trail that refuses to record because housekeeping failed is worse than a
    // directory that is one month too large.
    await pruneChainMonths({
      directory: path.dirname(file),
      currentMonthIndex: monthIndexOfFileName(path.basename(file)),
      retainedMonths: this.retainedMonths,
    }).catch(() => undefined)
    // Reading the last hash and appending the line that links to it is ONE
    // operation. Two emits that interleaved between the two steps both read the
    // same predecessor and both claimed it, so every second link was wrong and
    // the verifier reported "tampered" from the second line onward (measured on
    // the owner's real chains 2026-09-10: 31-51% of links broken).
    //
    // Both halves of the exclusion are needed. The in-process queue is what
    // makes concurrent emits inside one Node process safe, and it is also what
    // keeps the synchronous spin below from deadlocking against an await it can
    // never let run. The file lock is what makes a second PROCESS writing the
    // same tenant's chain safe -- the same primitive the durable event log's
    // append path takes for exactly this reason.
    await enqueueChainAppend(file, () => withCodevalancheFileLockAsync({
      lockPath: `${file}.lock`,
      onHeld: "audit_chain_append_lock_held",
      fn: () => this.appendChainLine(file, event),
    }))
  }

  private async appendChainLine(file: string, event: AuditEvent): Promise<void> {
    const tail = await resolveChainTail(file)
    const prevHash = tail.hash
    const canonical = canonicalizeEvent(event)
    const currentHash = sha256Hex(`${prevHash}\n${canonical}`)
    const line = JSON.stringify({
      event,
      prevHash,
      currentHash,
    })
    // Re-check containment immediately before the chain append: the sanitized
    // segment stops a traversing tenant id, but not a junction planted on the
    // audit root between the mkdir above and this write.
    const containedFile = await prepareContainedWriteUnderRoot({
      containmentRoot: this.rootDir,
      filePath: file,
      refusalLabel: "Audit chain file",
      createParentDirectory: false,
    })
    const payload = `${line}\n`
    await appendFileDurable(containedFile, payload)
    const size = tail.size + Buffer.byteLength(payload, "utf8")
    // The tail this append just wrote IS the next append's predecessor. Keeping
    // it (with the size it was observed at, so a foreign writer invalidates it)
    // is what removes the whole-file re-read that cost 11-16 ms and ~34 MB of
    // heap on the owner's 16.8 MB chain -- once per emit.
    rememberChainTail(file, { hash: currentHash, size })
    if (size > this.maxMonthBytes) await this.rotateChainFile(file, currentHash).catch(() => undefined)
  }

  /**
   * The month passed its cap. Rotate exactly the way the update-check audit
   * does: rename to `<file>.1` (one generation, the previous one is replaced)
   * and let the next append open a fresh file whose first entry still names the
   * hash it continues from, so the generations remain one chain.
   */
  private async rotateChainFile(file: string, continuationHash: string): Promise<void> {
    await moveEntry(file, `${file}.1`)
    rememberChainTail(file, { hash: continuationHash, size: 0 })
  }

  private async resolveFilePath(tenantId: string): Promise<string> {
    const date = this.nowFn()
    const year = date.getUTCFullYear().toString().padStart(4, "0")
    const month = (date.getUTCMonth() + 1).toString().padStart(2, "0")
    const segment = assertSingleSafePathSegment(tenantId)
    return path.join(this.rootDir, segment, CHAIN_DIRECTORY_NAME, `${year}-${month}.jsonl`)
  }
}

/**
 * A tenant id reaches this sink from an event actor, so it is UNTRUSTED input that
 * lands on a path. It must name exactly ONE directory: a separator, a drive letter
 * or a dot-segment would place the chain outside the audit root, and an audit trail
 * an attacker can relocate is worse than no audit trail at all.
 *
 * The control-character class is built with String.fromCharCode rather than written
 * as literals. A literal control character inside a character class lands on disk as
 * a raw byte and turns the file binary to every grep in the repo -- that has now
 * happened six times here, once while this very guard was being written.
 */
const AUDIT_SEGMENT_CONTROL_CHARACTERS = new RegExp(
  `[${String.fromCharCode(0)}-${String.fromCharCode(31)}${String.fromCharCode(127)}]`,
)

export function assertSingleSafePathSegment(tenantId: string): string {
  const candidate = tenantId.trim()
  const refuse = (reason: string): never => {
    throw new CodevalancheObservabilityError("audit_tenant_path_segment_refused", `audit sink refuses tenant path segment: ${reason}`)
  }
  if (candidate.length === 0) return refuse("empty")
  if (candidate === "." || candidate === "..") return refuse("dot segment")
  if (candidate.includes("/") || candidate.includes(String.fromCharCode(92))) return refuse("separator")
  if (/^[A-Za-z]:/.test(candidate)) return refuse("drive letter")
  if (candidate !== path.basename(candidate)) return refuse("not a single segment")
  if (AUDIT_SEGMENT_CONTROL_CHARACTERS.test(candidate)) return refuse("control character")
  return candidate
}

interface ChainEntry {
  event: AuditEvent
  prevHash: string
  currentHash: string
}

export type ChainVerificationResult =
  | {
      status: "ok"
      entries: number
      /**
       * Set when this file's first entry continues a rotated generation instead
       * of starting at genesis; carries the hash it continues from.
       */
      continuedFrom?: string
    }
  | {
      status: "tampered"
      entries: number
      firstBadLineNumber: number
      reason: "current-hash-mismatch" | "prev-hash-mismatch" | "malformed-json"
      expected?: string
      actual?: string
    }

/**
 * Walks a chain file and verifies every entry's hash links to the previous
 * line. Returns the line number of the first inconsistency.
 */
export async function verifyAuditChainFile(filePath: string): Promise<ChainVerificationResult> {
  let raw: string
  try {
    raw = await fs.readFile(filePath, "utf8")
  } catch {
    return { status: "ok", entries: 0 }
  }
  const lines = raw.split(/\r?\n/).filter((line) => line.length > 0)
  let expectedPrev = CHAIN_GENESIS_HASH
  let continuedFrom: string | undefined
  // A first entry may name a predecessor instead of genesis: that is a chain
  // continued across a rotation. While the rotated generation is still beside
  // it the link is CHECKED here; once retention has taken that generation away
  // there is nothing left to check it against, which is the same bargain the
  // update-check audit already makes for its own `.1` generation.
  if (lines.length > 0) {
    const firstPrev = readPrevHashOfLine(lines[0]!)
    if (firstPrev !== null && firstPrev !== CHAIN_GENESIS_HASH) {
      const rotated = `${filePath}.1`
      const rotatedLast = await readRotatedGenerationLastHash(rotated)
      if (rotatedLast !== null && rotatedLast !== firstPrev) {
        return {
          status: "tampered",
          entries: 0,
          firstBadLineNumber: 1,
          reason: "prev-hash-mismatch",
          expected: rotatedLast,
          actual: firstPrev,
        }
      }
      expectedPrev = firstPrev
      continuedFrom = firstPrev
    }
  }
  let processed = 0
  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1
    let parsed: ChainEntry
    try {
      parsed = JSON.parse(lines[index]!) as ChainEntry
    } catch {
      return {
        status: "tampered",
        entries: processed,
        firstBadLineNumber: lineNumber,
        reason: "malformed-json",
      }
    }
    if (parsed.prevHash !== expectedPrev) {
      return {
        status: "tampered",
        entries: processed,
        firstBadLineNumber: lineNumber,
        reason: "prev-hash-mismatch",
        expected: expectedPrev,
        actual: parsed.prevHash,
      }
    }
    const canonical = canonicalizeEvent(parsed.event)
    const recomputed = sha256Hex(`${parsed.prevHash}\n${canonical}`)
    if (recomputed !== parsed.currentHash) {
      return {
        status: "tampered",
        entries: processed,
        firstBadLineNumber: lineNumber,
        reason: "current-hash-mismatch",
        expected: recomputed,
        actual: parsed.currentHash,
      }
    }
    expectedPrev = parsed.currentHash
    processed += 1
  }
  return continuedFrom
    ? { status: "ok", entries: processed, continuedFrom }
    : { status: "ok", entries: processed }
}

function readPrevHashOfLine(line: string): string | null {
  try {
    const parsed = JSON.parse(line) as ChainEntry
    return typeof parsed.prevHash === "string" ? parsed.prevHash : null
  } catch {
    return null
  }
}

/** The last hash of a rotated generation, or null when there is no readable one. */
async function readRotatedGenerationLastHash(rotatedPath: string): Promise<string | null> {
  let size = 0
  try {
    size = (await fs.stat(rotatedPath)).size
  } catch {
    return null
  }
  if (size === 0) return null
  const hash = await readLastChainHash(rotatedPath, size)
  return hash === CHAIN_GENESIS_HASH ? null : hash
}

/**
 * One append at a time per chain file, inside this process. The tail is kept
 * only while the queue for a file is non-empty so a long-lived sink does not
 * accumulate an entry per tenant-month forever.
 */
const chainAppendQueues = new Map<string, { depth: number; tail: Promise<unknown> }>()

function enqueueChainAppend(filePath: string, run: () => Promise<void>): Promise<void> {
  const key = path.resolve(filePath)
  const existing = chainAppendQueues.get(key)
  const previous = existing ? existing.tail : Promise.resolve()
  const depth = (existing?.depth ?? 0) + 1
  const next = previous.then(run, run)
  chainAppendQueues.set(key, { depth, tail: next.catch(() => undefined) })
  return next.finally(() => {
    const current = chainAppendQueues.get(key)
    if (!current) return
    if (current.depth <= depth) chainAppendQueues.delete(key)
  })
}

type ChainTail = { hash: string; size: number }

/**
 * The last hash of each chain file this process appended to, with the size the
 * file had at that moment. The size is the invalidation: another process (or a
 * hand edit) that grew or truncated the file behind our back no longer matches,
 * and the tail is re-read from disk.
 */
const chainTails = new Map<string, ChainTail>()

function rememberChainTail(filePath: string, tail: ChainTail): void {
  chainTails.set(path.resolve(filePath), tail)
}

/**
 * Test seam: drops everything this process remembers about chain files, so the
 * next append behaves exactly like the first append after a restart (bounded
 * tail read from disk, retention re-evaluated).
 */
export function resetLocalChainAuditSinkMemory(): void {
  chainTails.clear()
  chainPrunedDirectories.clear()
}

async function resolveChainTail(filePath: string): Promise<ChainTail> {
  const key = path.resolve(filePath)
  let size = 0
  try {
    size = (await fs.stat(filePath)).size
  } catch {
    size = 0
  }
  const cached = chainTails.get(key)
  if (cached && cached.size === size) return cached
  const tail: ChainTail = { hash: await readLastChainHash(filePath, size), size }
  chainTails.set(key, tail)
  return tail
}

/**
 * Recovers the last hash of a chain WITHOUT reading the whole file: a bounded
 * positional read of the tail, grown only if it somehow held no complete line.
 * A file that does not exist yet may still be continuing the rotated generation
 * beside it, so the continuation is picked up there rather than silently
 * restarting the chain at genesis.
 */
async function readLastChainHash(filePath: string, knownSize?: number): Promise<string> {
  let size = knownSize
  if (size === undefined) {
    try {
      size = (await fs.stat(filePath)).size
    } catch {
      size = 0
    }
  }
  if (size === 0) {
    const rotated = `${filePath}.1`
    if (rotated === filePath) return CHAIN_GENESIS_HASH
    try {
      const rotatedSize = (await fs.stat(rotated)).size
      if (rotatedSize > 0) return await readLastChainHash(rotated, rotatedSize)
    } catch {
      // No rotated generation: this really is the start of a chain.
    }
    return CHAIN_GENESIS_HASH
  }
  for (let window = CHAIN_TAIL_READ_BYTES; ; window *= 16) {
    const chunk = await readChainFileTail(filePath, size, window)
    if (chunk === null) return CHAIN_GENESIS_HASH
    const truncated = window < size
    const hash = lastChainHashOfChunk(chunk, truncated)
    if (hash !== null) return hash
    // No complete line inside the window. Either the tail is corrupt (answer
    // genesis) or one entry is larger than the window (widen and retry).
    if (!truncated) return CHAIN_GENESIS_HASH
  }
}

async function readChainFileTail(
  filePath: string,
  size: number,
  window: number,
): Promise<string | null> {
  const length = Math.min(window, size)
  const start = size - length
  let handle: Awaited<ReturnType<typeof fs.open>>
  try {
    handle = await fs.open(filePath, "r")
  } catch {
    return null
  }
  try {
    const buffer = Buffer.allocUnsafe(length)
    const outcome = await handle.read(buffer, 0, length, start)
    return buffer.subarray(0, outcome.bytesRead).toString("utf8")
  } catch {
    return null
  } finally {
    await handle.close().catch(() => undefined)
  }
}

function lastChainHashOfChunk(chunk: string, startsMidFile: boolean): string | null {
  // A window that begins mid-file almost certainly begins mid-line; that first
  // fragment is not a record and must never be parsed as one.
  let usable = chunk
  if (startsMidFile) {
    const firstBreak = chunk.indexOf("\n")
    if (firstBreak < 0) return null
    usable = chunk.slice(firstBreak + 1)
  }
  const lines = usable.split(/\r?\n/).filter((line) => line.length > 0)
  if (lines.length === 0) return null
  try {
    const last = JSON.parse(lines[lines.length - 1]!) as ChainEntry
    if (typeof last.currentHash === "string" && last.currentHash.length > 0) {
      return last.currentHash
    }
  } catch {
    // fall through; corrupted tail starts a new chain segment with genesis.
  }
  return CHAIN_GENESIS_HASH
}

/** `2026-05.jsonl` / `2026-05.jsonl.1` -> a comparable month ordinal, or null. */
function monthIndexOfFileName(fileName: string): number | null {
  const match = CHAIN_FILE_NAME_PATTERN.exec(fileName)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  if (!Number.isInteger(year) || month < 1 || month > 12) return null
  return year * 12 + (month - 1)
}

/** Directories already pruned in this process, keyed to the month that pruned them. */
const chainPrunedDirectories = new Map<string, number>()

async function pruneChainMonths(input: {
  directory: string
  currentMonthIndex: number | null
  retainedMonths: number
}): Promise<void> {
  if (input.currentMonthIndex === null) return
  const key = path.resolve(input.directory)
  if (chainPrunedDirectories.get(key) === input.currentMonthIndex) return
  chainPrunedDirectories.set(key, input.currentMonthIndex)
  const entries = await fs.readdir(key, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    const monthIndex = monthIndexOfFileName(entry.name)
    if (monthIndex === null) continue
    if (input.currentMonthIndex - monthIndex <= input.retainedMonths) continue
    const target = path.join(key, entry.name)
    // Only a regular file directly inside this audit directory is ever removed:
    // never a directory, and never a link that could point out of the root.
    const stats = await fs.lstat(target).catch(() => null)
    if (!stats || !stats.isFile() || stats.isSymbolicLink()) continue
    if (path.dirname(path.resolve(target)) !== key) continue
    await fs.rm(target, { force: true }).catch(() => undefined)
    chainTails.delete(path.resolve(target))
  }
}

function canonicalizeEvent(event: AuditEvent): string {
  // Stable serialization for hashing: sort keys at every level.
  const stable = sortKeys(event)
  return JSON.stringify(stable)
}

function sortKeys(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value
  if (Array.isArray(value)) return value.map(sortKeys)
  const keys = Object.keys(value as Record<string, unknown>).sort()
  const result: Record<string, unknown> = {}
  for (const key of keys) {
    result[key] = sortKeys((value as Record<string, unknown>)[key])
  }
  return result
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex")
}

export { WebhookAuditSink } from "./auditWebhookSink.ts"
export type { WebhookAuditSinkOptions } from "./auditWebhookSink.ts"
