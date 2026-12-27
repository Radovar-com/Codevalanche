// The update audit trail for CHECKS.
//
// `updates/update-audit.jsonl` records what the installer did — authorized,
// refused, failed — and nothing else. So when the feed answered 404 for the
// length of a publish and the app showed a failed check for a whole session
// (COMPUTER-USE-TEST-20260904.md, Round 7, D28), the profile held no record
// that a check had ever run: the only evidence was a screenshot. A trail that
// starts at the install is a trail that cannot explain why an install never
// happened.
//
// This is the same discipline applied to the other half: an append-only
// hash-chained file, `updates/update-check-audit.jsonl`, verified in full
// before every append and refused rather than repaired when the chain breaks.
//
// It is a SIBLING file, not more lines in `update-audit.jsonl`, and that is
// deliberate. The install audit is written by the shell (Rust, under its own
// lock file) while checks are decided in the sidecar; two processes appending
// to one hash chain is a torn chain, and a torn install audit is worse than a
// missing check record. One writer per file.

import { createHash } from "node:crypto"
import { mkdir, readFile } from "node:fs/promises"
import { appendFileDurable, moveEntry, writeFileAtomicDurable } from "../../../desktop/bridge/durable-file-io.mjs"
import path from "node:path"

export const CODEVALANCHE_DESKTOP_UPDATE_CHECK_AUDIT_SCHEMA = "codevalanche-desktop-update-check-audit-v1"
export const CODEVALANCHE_DESKTOP_UPDATE_CHECK_AUDIT_FILE_NAME = "update-check-audit.jsonl"

/** A chain longer than this rotates; the reader answers from the live file. */
export const CODEVALANCHE_DESKTOP_UPDATE_CHECK_AUDIT_MAX_ENTRIES = 500
const MAX_AUDIT_BYTES = 1_000_000

export type CodevalancheDesktopUpdateCheckAuditEvent =
  | "update_check_succeeded"
  | "update_check_failed"

export type CodevalancheDesktopUpdateCheckAuditEntry = {
  readonly schema: typeof CODEVALANCHE_DESKTOP_UPDATE_CHECK_AUDIT_SCHEMA
  readonly sequence: number
  readonly previousHash: string | null
  readonly occurredAt: string
  readonly event: CodevalancheDesktopUpdateCheckAuditEvent
  /** "update_available" | "up_to_date" | "update_feed_not_published" | the refusal code of a failed check. */
  readonly outcome: string
  readonly fromVersion: string
  /** The offered version, or "" when the check found nothing or failed. */
  readonly toVersion: string
  readonly rolloutStage: "canary" | "staged" | "general"
  readonly reason: string
  readonly hash: string
}

export type CodevalancheDesktopUpdateCheckObservation = {
  readonly ok: boolean
  readonly error?: string
  readonly status: string
  readonly currentVersion: string
  readonly latestVersion: string
  readonly failureCode: string
  readonly rolloutStage?: "canary" | "staged" | "general"
}

const ROLLOUT_STAGES = new Set(["canary", "staged", "general"])
const VERSION_TEXT = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/u
const CODE_TEXT = /^[a-z][a-z0-9_]{0,63}$/u

export function resolveCodevalancheDesktopUpdateCheckAuditPath(userDataPath: string): string {
  return path.join(userDataPath, "updates", CODEVALANCHE_DESKTOP_UPDATE_CHECK_AUDIT_FILE_NAME)
}

function hashUnsignedEntry(unsigned: Omit<CodevalancheDesktopUpdateCheckAuditEntry, "hash">): string {
  return createHash("sha256").update(JSON.stringify(unsigned), "utf8").digest("hex")
}

function safeVersion(value: string): string {
  const trimmed = String(value || "").trim()
  return VERSION_TEXT.test(trimmed) ? trimmed : ""
}

function safeCode(value: string, fallback: string): string {
  const trimmed = String(value || "").trim()
  return CODE_TEXT.test(trimmed) ? trimmed : fallback
}

/**
 * Turns one settled check into the record that describes it. Nothing here can
 * carry a URL, a token or a header: the trail says WHAT happened and to which
 * versions, never where it went looking.
 */
export function buildCodevalancheDesktopUpdateCheckAuditEntry(input: {
  readonly observation: CodevalancheDesktopUpdateCheckObservation
  readonly previous: Pick<CodevalancheDesktopUpdateCheckAuditEntry, "sequence" | "hash"> | null
  readonly occurredAt: Date
}): CodevalancheDesktopUpdateCheckAuditEntry {
  const observation = input.observation
  const failed = !observation.ok || observation.status === "failed"
  const offered = !failed && observation.status === "available"
  const unsigned: Omit<CodevalancheDesktopUpdateCheckAuditEntry, "hash"> = {
    schema: CODEVALANCHE_DESKTOP_UPDATE_CHECK_AUDIT_SCHEMA,
    sequence: (input.previous?.sequence ?? 0) + 1,
    previousHash: input.previous?.hash ?? null,
    occurredAt: input.occurredAt.toISOString(),
    event: failed ? "update_check_failed" : "update_check_succeeded",
    outcome: failed
      ? safeCode(observation.failureCode || observation.error || "", "update_check_failed")
      : offered ? "update_available"
        // A 404 feed is a successful check of an empty channel, not a failure.
        : observation.failureCode === "update_feed_not_published" ? "update_feed_not_published" : "up_to_date",
    fromVersion: safeVersion(observation.currentVersion),
    toVersion: offered ? safeVersion(observation.latestVersion) : "",
    rolloutStage: ROLLOUT_STAGES.has(String(observation.rolloutStage))
      ? observation.rolloutStage as "canary" | "staged" | "general"
      : "general",
    reason: failed ? safeCode(observation.error || observation.failureCode || "", "update_check_failed") : "",
  }
  return { ...unsigned, hash: hashUnsignedEntry(unsigned) }
}

/**
 * Verifies the whole chain and returns it oldest-first, or null when anything
 * about it is wrong. A first entry may carry a `previousHash` — that is a chain
 * continued across a rotation, and the link it names is checked by whoever
 * still holds the rotated generation.
 */
export function parseCodevalancheDesktopUpdateCheckAudit(
  value: string,
): readonly CodevalancheDesktopUpdateCheckAuditEntry[] | null {
  if (value.length > MAX_AUDIT_BYTES) return null
  const lines = value.split(/\r?\n/u).filter(Boolean)
  if (lines.length > CODEVALANCHE_DESKTOP_UPDATE_CHECK_AUDIT_MAX_ENTRIES) return null
  const entries: CodevalancheDesktopUpdateCheckAuditEntry[] = []
  let previousHash: string | null = null
  try {
    for (let index = 0; index < lines.length; index += 1) {
      const entry = JSON.parse(lines[index] || "") as CodevalancheDesktopUpdateCheckAuditEntry
      if (!entry || typeof entry !== "object") return null
      const { hash, ...unsigned } = entry
      if (
        entry.schema !== CODEVALANCHE_DESKTOP_UPDATE_CHECK_AUDIT_SCHEMA
        || !Number.isSafeInteger(entry.sequence)
        || entry.sequence !== index + 1
        || (index === 0
          ? !(entry.previousHash === null || typeof entry.previousHash === "string")
          : entry.previousHash !== previousHash)
        || typeof entry.occurredAt !== "string"
        || !Number.isFinite(Date.parse(entry.occurredAt))
        || (entry.event !== "update_check_succeeded" && entry.event !== "update_check_failed")
        || typeof entry.outcome !== "string"
        || typeof entry.fromVersion !== "string"
        || typeof entry.toVersion !== "string"
        || !ROLLOUT_STAGES.has(entry.rolloutStage)
        || typeof entry.reason !== "string"
        || hash !== hashUnsignedEntry(unsigned as Omit<CodevalancheDesktopUpdateCheckAuditEntry, "hash">)
      ) return null
      entries.push(entry)
      previousHash = hash
    }
  } catch {
    return null
  }
  return entries
}

export type CodevalancheDesktopUpdateCheckAuditIo = {
  readonly readText: (filePath: string) => Promise<string>
  readonly appendText: (filePath: string, text: string) => Promise<void>
  readonly writeText: (filePath: string, text: string) => Promise<void>
  readonly rotate: (fromPath: string, toPath: string) => Promise<void>
  readonly ensureDirectory: (directory: string) => Promise<void>
}

const defaultIo: CodevalancheDesktopUpdateCheckAuditIo = {
  readText: (filePath) => readFile(filePath, "utf8"),
  appendText: (filePath, text) => appendFileDurable(filePath, text),
  writeText: (filePath, text) => writeFileAtomicDurable(filePath, text),
  rotate: (fromPath, toPath) => moveEntry(fromPath, toPath),
  ensureDirectory: async (directory) => { await mkdir(directory, { recursive: true }) },
}

export type CodevalancheDesktopUpdateCheckAuditResult =
  | { readonly recorded: true; readonly entry: CodevalancheDesktopUpdateCheckAuditEntry; readonly rotated: boolean }
  | { readonly recorded: false; readonly reason: "chain_invalid" | "write_failed" }

// Appends are serialized: two checks that settle at the same moment must not
// read the same tail and write two entries claiming the same sequence.
let appendQueue: Promise<unknown> = Promise.resolve()

export async function appendCodevalancheDesktopUpdateCheckAuditEntry(input: {
  readonly auditPath: string
  readonly observation: CodevalancheDesktopUpdateCheckObservation
  readonly now?: () => Date
  readonly io?: Partial<CodevalancheDesktopUpdateCheckAuditIo>
}): Promise<CodevalancheDesktopUpdateCheckAuditResult> {
  const run = appendQueue.then(() => appendOnce(input), () => appendOnce(input))
  appendQueue = run.catch(() => undefined)
  return run
}

async function appendOnce(input: {
  readonly auditPath: string
  readonly observation: CodevalancheDesktopUpdateCheckObservation
  readonly now?: () => Date
  readonly io?: Partial<CodevalancheDesktopUpdateCheckAuditIo>
}): Promise<CodevalancheDesktopUpdateCheckAuditResult> {
  const io = { ...defaultIo, ...input.io }
  let existing = ""
  try {
    existing = await io.readText(input.auditPath)
  } catch {
    existing = ""
  }
  const chain = existing.trim() ? parseCodevalancheDesktopUpdateCheckAudit(existing) : []
  if (chain === null) {
    // An append onto a chain nobody can verify is not evidence. Refuse, and let
    // the check itself carry on: recording is never allowed to fail a check.
    return { recorded: false, reason: "chain_invalid" }
  }
  const last = chain.length > 0 ? chain[chain.length - 1]! : null
  const rotating = chain.length >= CODEVALANCHE_DESKTOP_UPDATE_CHECK_AUDIT_MAX_ENTRIES
  const entry = buildCodevalancheDesktopUpdateCheckAuditEntry({
    observation: input.observation,
    // A rotation starts a new file whose first entry still names the hash it
    // continues from, so the generations remain one chain.
    previous: rotating ? (last ? { sequence: 0, hash: last.hash } : null) : last,
    occurredAt: (input.now ?? (() => new Date()))(),
  })
  const line = `${JSON.stringify(entry)}\n`
  try {
    await io.ensureDirectory(path.dirname(input.auditPath))
    if (rotating) {
      await io.rotate(input.auditPath, `${input.auditPath}.1`)
      await io.writeText(input.auditPath, line)
    } else {
      await io.appendText(input.auditPath, line)
    }
  } catch {
    return { recorded: false, reason: "write_failed" }
  }
  return { recorded: true, entry, rotated: rotating }
}

/** Reads the live generation, newest first, for the release-history surface. */
export async function readCodevalancheDesktopUpdateCheckAudit(input: {
  readonly auditPath: string
  readonly readText?: (filePath: string) => Promise<string>
}): Promise<{
  readonly entries: readonly CodevalancheDesktopUpdateCheckAuditEntry[]
  readonly state: "ready" | "unavailable" | "invalid"
}> {
  const readText = input.readText ?? defaultIo.readText
  let source: string
  try {
    source = await readText(input.auditPath)
  } catch {
    return { entries: [], state: "unavailable" }
  }
  const parsed = source.trim() ? parseCodevalancheDesktopUpdateCheckAudit(source) : []
  return parsed === null
    ? { entries: [], state: "invalid" }
    : { entries: [...parsed].reverse(), state: "ready" }
}
