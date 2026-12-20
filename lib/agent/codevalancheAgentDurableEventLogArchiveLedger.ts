import { createHash, createHmac, timingSafeEqual } from "node:crypto"
import fs from "node:fs"
import zlib from "node:zlib"

import { resolveCodevalancheAgentDurableEventLogArchiveLedgerPath } from "./codevalancheAgentDurableEventLogCacheVersion.ts"
import type {
  CodevalancheAgentDurableEventLogManifest,
  CodevalancheAgentDurableEventLogPaths,
} from "./codevalancheAgentDurableEventLog.ts"

/**
 * A (owner, 12 Oct 2026): the signed record of which journal lines an archive
 * compaction rewrote, and what they were before.
 *
 * WHY IT EXISTS. `events.audit.jsonl` is never touched: every line of it still
 * carries the sha256 of the ORIGINAL event line, and its HMAC chain still
 * verifies end to end. A compaction replaces the raw output of old, finished
 * runs with a stub (and masks secrets in what it keeps), so for those lines the
 * live text no longer hashes to the audit entry -- the original is in the
 * archive, where it still does. This ledger is what lets the verifier tell a
 * line the compactor rewrote from a line someone tampered with:
 *
 *  - `bitmap` names the rewritten lines (bit n-1 for line n);
 *  - `digest` chains, in line order, every rewritten line's number, the audit's
 *    hash of its original and the sha256 of its live text;
 *  - the whole record is an HMAC under the journal's own audit key.
 *
 * A walk skips the per-line hash comparison ONLY for a line the bitmap names,
 * folds it into the digest, and refuses the journal if the folded digest, the
 * count or the coverage differ from the ledger. Changing a rewritten line,
 * moving it, un-marking or marking a line, or deleting the ledger (the stubs
 * then fail their audit hash) is therefore still a refusal. Lines appended after
 * the compaction are outside the ledger and verified exactly as before.
 *
 * WHY NOT IN THE HEAD. The head's shape is checked key by key by every build,
 * including the ones already installed; a new key would make an older build
 * refuse a journal that never needed the ledger.
 */

type CodevalancheAgentDurableEventLogArchivePass = {
  /** `<passId>`, also the archive's file name stem under `archive/`. */
  id: string
  createdAt: string
  /** Relative to the journal root, `/`-separated. */
  archive: string
  archiveSha256: string
  archiveBytes: number
  records: number
}

export type CodevalancheAgentDurableEventLogArchiveLedger = {
  v: 1
  logId: string
  keyId: string
  /** The bitmap covers lines 1..lineCount. */
  lineCount: number
  rewrittenCount: number
  /** deflate-raw of the bitmap, base64. */
  bitmap: string
  digest: string
  passes: CodevalancheAgentDurableEventLogArchivePass[]
  mac: string
}

const LEDGER_MAC_DOMAIN = "codevalanche-agent-durable-event-log-archive-ledger-v1"
export const CODEVALANCHE_AGENT_ARCHIVE_LEDGER_DIGEST_SEED = createHash("sha256")
  .update("codevalanche-agent-durable-event-log-archive-ledger-digest-v1").digest("hex")
const LEDGER_KEYS = ["v", "logId", "keyId", "lineCount", "rewrittenCount", "bitmap", "digest", "passes", "mac"]
const MAX_LEDGER_BYTES = 64 * 1024 * 1024

/** One rewritten line folded into the running digest. Both hashes are `sha256:<hex>`. */
export function foldCodevalancheAgentArchiveLedgerDigest(previous: string, lineNumber: number, originalHash: string, liveHash: string): string {
  return createHash("sha256").update(`${previous}\n${lineNumber}\n${originalHash}\n${liveHash}`).digest("hex")
}

export function encodeCodevalancheAgentArchiveLedgerBitmap(bitmap: Uint8Array): string {
  return zlib.deflateRawSync(bitmap).toString("base64")
}

export function decodeCodevalancheAgentArchiveLedgerBitmap(encoded: string, lineCount: number): Uint8Array {
  const expected = Math.ceil(lineCount / 8)
  const raw = zlib.inflateRawSync(Buffer.from(encoded, "base64"), { maxOutputLength: Math.max(1, expected) })
  if (raw.length !== expected) throw new Error("codevalanche_agent_event_log_archive_ledger_bitmap_size")
  return raw
}

export function isCodevalancheAgentArchiveLedgerBitSet(bitmap: Uint8Array, lineNumber: number): boolean {
  const index = lineNumber - 1
  return index >= 0 && index < bitmap.length * 8 && ((bitmap[index >> 3] as number) & (1 << (index & 7))) !== 0
}

export function setCodevalancheAgentArchiveLedgerBit(bitmap: Uint8Array, lineNumber: number): void {
  const index = lineNumber - 1
  bitmap[index >> 3] = (bitmap[index >> 3] as number) | (1 << (index & 7))
}

export function signCodevalancheAgentDurableEventLogArchiveLedger(
  unsigned: Omit<CodevalancheAgentDurableEventLogArchiveLedger, "mac">,
  secret: string,
): CodevalancheAgentDurableEventLogArchiveLedger {
  return { ...unsigned, mac: macOf(unsigned, secret) }
}

export function serializeCodevalancheAgentDurableEventLogArchiveLedger(ledger: CodevalancheAgentDurableEventLogArchiveLedger): string {
  return `${JSON.stringify(ledger)}\n`
}

/**
 * The ledger as written, checked: shape, journal identity and MAC. Null when
 * the journal has none. Throws on anything else -- a ledger that does not
 * verify can excuse nothing, and silently ignoring it would refuse the journal
 * for the wrong reason.
 */
export function parseCodevalancheAgentDurableEventLogArchiveLedger(input: {
  raw: string
  manifest: CodevalancheAgentDurableEventLogManifest
  secret: string
}): CodevalancheAgentDurableEventLogArchiveLedger {
  let ledger: CodevalancheAgentDurableEventLogArchiveLedger
  try {
    ledger = JSON.parse(input.raw) as CodevalancheAgentDurableEventLogArchiveLedger
  } catch {
    throw new Error("codevalanche_agent_event_log_archive_ledger_invalid_json")
  }
  const keys = ledger && typeof ledger === "object" ? Object.keys(ledger).sort() : []
  if (keys.join(",") !== [...LEDGER_KEYS].sort().join(",")) throw new Error("codevalanche_agent_event_log_archive_ledger_invalid_shape")
  const audit = input.manifest.audit
  if (!audit || ledger.v !== 1 || ledger.logId !== audit.logId || ledger.keyId !== audit.keyId) {
    throw new Error("codevalanche_agent_event_log_archive_ledger_identity_mismatch")
  }
  if (!Number.isSafeInteger(ledger.lineCount) || ledger.lineCount < 0
    || !Number.isSafeInteger(ledger.rewrittenCount) || ledger.rewrittenCount < 0 || ledger.rewrittenCount > ledger.lineCount
    || typeof ledger.bitmap !== "string" || !/^[a-f0-9]{64}$/.test(String(ledger.digest)) || !Array.isArray(ledger.passes)
    || typeof ledger.mac !== "string" || !/^[a-f0-9]{64}$/.test(ledger.mac)) {
    throw new Error("codevalanche_agent_event_log_archive_ledger_invalid_shape")
  }
  const { mac, ...unsigned } = ledger
  if (!timingSafeEqual(Buffer.from(macOf(unsigned, input.secret), "hex"), Buffer.from(mac, "hex"))) {
    throw new Error("codevalanche_agent_event_log_archive_ledger_mac_mismatch")
  }
  return ledger
}

export function readCodevalancheAgentDurableEventLogArchiveLedgerRaw(paths: Pick<CodevalancheAgentDurableEventLogPaths, "rootDir">): string | null {
  const filePath = resolveCodevalancheAgentDurableEventLogArchiveLedgerPath(paths)
  try {
    const stat = fs.statSync(/*turbopackIgnore: true*/ filePath)
    if (!stat.isFile() || stat.size > MAX_LEDGER_BYTES) throw new Error("codevalanche_agent_event_log_archive_ledger_invalid_file")
    return fs.readFileSync(/*turbopackIgnore: true*/ filePath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null
    throw error
  }
}

/**
 * The walk's view of a ledger: which lines it may not hash-compare, and the
 * check it must pass at the end.
 */
export type CodevalancheAgentArchiveLedgerCheck = {
  isRewritten(lineNumber: number): boolean
  fold(lineNumber: number, originalHash: string, liveHash: string): void
  /** Null when the walk agrees with the ledger; the refusal reason otherwise. */
  finish(verifiedLineCount: number): string | null
}

export function createCodevalancheAgentArchiveLedgerCheck(
  ledger: CodevalancheAgentDurableEventLogArchiveLedger,
): CodevalancheAgentArchiveLedgerCheck {
  const bitmap = decodeCodevalancheAgentArchiveLedgerBitmap(ledger.bitmap, ledger.lineCount)
  let digest = CODEVALANCHE_AGENT_ARCHIVE_LEDGER_DIGEST_SEED
  let folded = 0
  return {
    isRewritten: (lineNumber) => lineNumber <= ledger.lineCount && isCodevalancheAgentArchiveLedgerBitSet(bitmap, lineNumber),
    fold: (lineNumber, originalHash, liveHash) => {
      digest = foldCodevalancheAgentArchiveLedgerDigest(digest, lineNumber, originalHash, liveHash)
      folded += 1
    },
    finish: (verifiedLineCount) => {
      if (verifiedLineCount < ledger.lineCount) return `codevalanche_agent_event_log_archive_ledger_coverage_mismatch:${ledger.lineCount}:${verifiedLineCount}`
      if (folded !== ledger.rewrittenCount) return `codevalanche_agent_event_log_archive_ledger_count_mismatch:${ledger.rewrittenCount}:${folded}`
      if (digest !== ledger.digest) return "codevalanche_agent_event_log_archive_ledger_digest_mismatch"
      return null
    },
  }
}

function macOf(unsigned: unknown, secret: string): string {
  return createHmac("sha256", secret).update(stableStringify({ domain: LEDGER_MAC_DOMAIN, payload: unsigned })).digest("hex")
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`
  if (!value || typeof value !== "object") return JSON.stringify(value)
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`
}
