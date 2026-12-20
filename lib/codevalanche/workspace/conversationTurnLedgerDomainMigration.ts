/**
 * The conversation-turn ledger across the `ea39fa1a9` hash-domain rename.
 *
 * A ledger written before that commit is a complete, valid, internally
 * consistent journal — under the OLD domain set. It sits in a directory whose
 * three path segments are `creator-conversation-turn-{tenant,workspace,
 * conversation}-v1` digests, its records carry a `creator-conversation-turn-
 * identity-v1` identityHash, and its hash chain is built from
 * `creator-conversation-turn-record-v1`. The current build looks in a
 * different directory, finds nothing, and reports the conversation as having
 * no turns at all.
 *
 * The three rules this module follows:
 *
 *   1. BOTH locations are resolved, and the ledger is validated with the domain
 *      set selected by the path it was FOUND at. Nothing is read under a domain
 *      set it was not written with.
 *   2. Domains are never mixed. The legacy journal is validated end to end
 *      under the legacy set before a single canonical byte is derived, and the
 *      derived journal is re-validated end to end under the canonical set
 *      before it is published. A ledger that does not verify under its own
 *      domain set is a corrupt ledger and stays one.
 *   3. Publication is transactional and additive. The canonical journal appears
 *      whole or not at all, and the legacy file is left exactly where it is —
 *      it is the only copy an older shell could still read, and once the
 *      canonical ledger exists nothing consults it again.
 *
 * WHY DIGESTS ARE RE-DERIVED RATHER THAN COPIED. The record digest is the hash
 * chain. Copying legacy bytes into the canonical path would produce a ledger
 * that verifies under neither set from then on — the path would say canonical
 * and the records would say legacy. Re-deriving is the only way to end with one
 * consistent domain, so every digest the records refer to each other by
 * (`prevDigest`, `baseDigest`, and the digest inside `baseWatermark` /
 * `parentWatermark`) is remapped through the same old-to-new table in one pass.
 * `branchAnchor.sourceWatermark` is deliberately NOT remapped: it names a
 * position in a DIFFERENT conversation's ledger, whose own domain this
 * migration knows nothing about.
 */
import { closeSync, linkSync, mkdirSync, rmSync, statSync } from "node:fs"
import { openScratchFileSync } from "../../../desktop/bridge/durable-file-io.mjs"
import { randomUUID } from "node:crypto"

import {
  assertCodevalancheConversationTurnIdentity,
  buildCodevalancheConversationTurnWatermark,
  parseCodevalancheConversationTurnWatermark,
  stableCodevalancheConversationTurnJson,
  CODEVALANCHE_CONVERSATION_TURN_HASH_DOMAINS,
  CODEVALANCHE_CONVERSATION_TURN_LEGACY_HASH_DOMAINS,
  CodevalancheConversationTurnLedgerError,
  type CodevalancheConversationTurnIdentity,
} from "./conversationTurnLedgerContract.ts"
import {
  buildCodevalancheConversationTurnRecordDigest,
  parseCodevalancheConversationTurnJournal,
} from "./conversationTurnLedgerJournal.ts"
import {
  readCodevalancheConversationTurnLedgerBytes,
  replaceCodevalancheConversationTurnLedgerAtomically,
  resolveCodevalancheConversationTurnLedgerPaths,
  writeCodevalancheConversationTurnBufferAll,
} from "./conversationTurnLedgerIo.ts"

export type CodevalancheConversationTurnLedgerDomainMigrationOutcome =
  | "canonical_ledger_present"
  | "no_legacy_ledger"
  | "published"
  | "published_by_another_process"

/**
 * Publishes a canonical journal for `identity` when the only ledger on disk is
 * a pre-rename one. Idempotent, and safe to call on every read.
 */
export function publishCanonicalCodevalancheConversationTurnLedger(input: {
  rootDir: string
  identity: CodevalancheConversationTurnIdentity
}): CodevalancheConversationTurnLedgerDomainMigrationOutcome {
  const identity = assertCodevalancheConversationTurnIdentity(input.identity)
  const canonical = resolveCodevalancheConversationTurnLedgerPaths({
    rootDir: input.rootDir,
    identity,
    domains: CODEVALANCHE_CONVERSATION_TURN_HASH_DOMAINS,
  })
  if (readCodevalancheConversationTurnLedgerBytes(canonical.ledgerFile).byteLength > 0) {
    return "canonical_ledger_present"
  }
  const legacy = resolveCodevalancheConversationTurnLedgerPaths({
    rootDir: input.rootDir,
    identity,
    domains: CODEVALANCHE_CONVERSATION_TURN_LEGACY_HASH_DOMAINS,
  })
  if (legacy.ledgerFile === canonical.ledgerFile) return "no_legacy_ledger"
  const legacyBytes = readCodevalancheConversationTurnLedgerBytes(legacy.ledgerFile)
  if (legacyBytes.byteLength === 0) return "no_legacy_ledger"

  // (1) Validate end to end under the legacy set. A corrupt legacy ledger
  // throws here and is never partially carried forward.
  const legacyState = parseCodevalancheConversationTurnJournal({
    bytes: legacyBytes,
    identity,
    identityHash: legacy.identityHash,
    domains: CODEVALANCHE_CONVERSATION_TURN_LEGACY_HASH_DOMAINS,
  })

  // (2) Re-derive under the canonical set, remapping every intra-ledger digest.
  const canonicalBytes = rederiveCanonicalJournal(legacyState.records, canonical.identityHash)

  // (3) Re-validate end to end under the canonical set, and prove the content
  // is the same journal — not merely a well-formed one.
  const canonicalState = parseCodevalancheConversationTurnJournal({
    bytes: canonicalBytes,
    identity,
    identityHash: canonical.identityHash,
    domains: CODEVALANCHE_CONVERSATION_TURN_HASH_DOMAINS,
  })
  assertSameJournalContent(legacyState.records, canonicalState.records)

  return publishAtomically(canonical.ledgerDir, canonical.ledgerFile, canonicalBytes)
}

type LedgerRecord = Record<string, unknown>

function rederiveCanonicalJournal(records: readonly unknown[], identityHash: string): Buffer {
  const digestByLegacyDigest = new Map<string, string>()
  let previousDigest: string | null = null
  const lines: string[] = []
  for (const value of records) {
    const legacyRecord = value as LedgerRecord
    const legacyDigest = legacyRecord.digest as string
    const { digest: _digest, ...unsigned } = legacyRecord
    const next: LedgerRecord = { ...unsigned }
    next.identityHash = identityHash
    next.prevDigest = previousDigest
    // A branch's first turn is based on its anchor in the SOURCE ledger. That
    // digest lives in another journal and keeps its value; it is the only
    // external reference allowed through.
    const anchor = next.branchAnchor as { sourceWatermark?: unknown } | null | undefined
    if (anchor && typeof anchor.sourceWatermark === "string") {
      const external = parseCodevalancheConversationTurnWatermark(anchor.sourceWatermark).digest
      digestByLegacyDigest.set(external, external)
    }
    remapDigestField(next, "baseDigest", digestByLegacyDigest)
    remapWatermarkField(next, "baseWatermark", digestByLegacyDigest)
    remapWatermarkField(next, "parentWatermark", digestByLegacyDigest)
    const digest = buildCodevalancheConversationTurnRecordDigest(
      next,
      CODEVALANCHE_CONVERSATION_TURN_HASH_DOMAINS,
    )
    digestByLegacyDigest.set(legacyDigest, digest)
    previousDigest = digest
    lines.push(JSON.stringify({ ...next, digest }))
  }
  return Buffer.from(lines.map((line) => `${line}\n`).join(""), "utf8")
}

function remapDigestField(
  record: LedgerRecord,
  key: string,
  digestByLegacyDigest: ReadonlyMap<string, string>,
): void {
  const value = record[key]
  if (typeof value !== "string") return
  const mapped = digestByLegacyDigest.get(value)
  if (!mapped) throw unresolvedReference(`${key}`)
  record[key] = mapped
}

function remapWatermarkField(
  record: LedgerRecord,
  key: string,
  digestByLegacyDigest: ReadonlyMap<string, string>,
): void {
  const value = record[key]
  if (typeof value !== "string") return
  const parsed = parseCodevalancheConversationTurnWatermark(value)
  const mapped = digestByLegacyDigest.get(parsed.digest)
  if (!mapped) throw unresolvedReference(`${key}`)
  record[key] = buildCodevalancheConversationTurnWatermark(parsed.revision, mapped)
}

function unresolvedReference(field: string): CodevalancheConversationTurnLedgerError {
  return new CodevalancheConversationTurnLedgerError(
    "ledger_corrupt",
    `legacy_domain_unresolved_reference:${field}`,
  )
}

/**
 * The derived journal must be the same journal. Every field except the four
 * this migration is allowed to touch has to compare identical, record for
 * record — otherwise the re-derivation dropped or invented something.
 */
function assertSameJournalContent(legacy: readonly unknown[], canonical: readonly unknown[]): void {
  if (legacy.length !== canonical.length) {
    throw new CodevalancheConversationTurnLedgerError("ledger_corrupt", "legacy_domain_record_count")
  }
  const derived = new Set(["digest", "identityHash", "prevDigest", "baseDigest", "baseWatermark", "parentWatermark"])
  for (let index = 0; index < legacy.length; index += 1) {
    const before = strip(legacy[index] as LedgerRecord, derived)
    const after = strip(canonical[index] as LedgerRecord, derived)
    if (stableCodevalancheConversationTurnJson(before) !== stableCodevalancheConversationTurnJson(after)) {
      throw new CodevalancheConversationTurnLedgerError(
        "ledger_corrupt",
        `legacy_domain_content_drift:${index + 1}`,
      )
    }
  }
}

function strip(record: LedgerRecord, keys: ReadonlySet<string>): LedgerRecord {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !keys.has(key)))
}

/**
 * Exclusive create is the publication: whichever process links its temporary
 * file onto the canonical name first wins, and the other simply finds the
 * ledger already there. The one clobbering case is a ZERO-BYTE canonical file,
 * which is what `ensureCodevalancheConversationTurnLedgerFile` leaves behind
 * when a writer opened the location before this migration ran; an empty file
 * carries no turns, so replacing it loses nothing.
 */
function publishAtomically(
  directory: string,
  ledgerFile: string,
  bytes: Buffer,
): CodevalancheConversationTurnLedgerDomainMigrationOutcome {
  mkdirSync(/*turbopackIgnore: true*/ directory, { recursive: true, mode: 0o700 })
  const temporary = `${ledgerFile}.${process.pid}.${randomUUID()}.migration.tmp`
  let fd: number | null = null
  try {
    fd = openScratchFileSync(/*turbopackIgnore: true*/ temporary, "wx", 0o600)
    writeCodevalancheConversationTurnBufferAll(fd, bytes)
    closeSync(fd)
    fd = null
    try {
      linkSync(temporary, ledgerFile)
      return "published"
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      if (statSync(/*turbopackIgnore: true*/ ledgerFile).size > 0) {
        return "published_by_another_process"
      }
      replaceCodevalancheConversationTurnLedgerAtomically(ledgerFile, bytes)
      return "published"
    }
  } finally {
    if (fd !== null) closeSync(fd)
    try { rmSync(/*turbopackIgnore: true*/ temporary, { force: true }) } catch { /* best effort */ }
  }
}
