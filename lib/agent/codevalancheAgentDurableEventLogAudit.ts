import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

import { createExclusiveFileSync, moveEntrySync, openScratchFileSync } from "../../desktop/bridge/durable-file-io.mjs"
import { writeAllToDescriptorSync } from "./codevalancheDescriptorWriteAll.ts"

import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"
import { withCodevalancheFileLock } from "./codevalancheAgentRunLease.ts"
import { scanCodevalancheAgentDurableEventLogJsonl } from "./codevalancheAgentDurableEventLogScan.ts"
import {
  closeCodevalancheDurableHandle,
  runCodevalancheDurableStepsSync,
  type CodevalancheDurableSteps,
} from "./codevalancheAgentDurableSteps.ts"
import type {
  CodevalancheAgentDurableEventAuditEntry,
  CodevalancheAgentDurableEventLogAuditManifest,
  CodevalancheAgentDurableEventLogHead,
  CodevalancheAgentDurableEventLogManifest,
  CodevalancheAgentDurableEventLogPaths,
} from "./codevalancheAgentDurableEventLog.ts"

export function ensureCodevalancheAgentDurableEventLogAuditKey(
  paths: CodevalancheAgentDurableEventLogPaths,
  input: {
    auditKeyPath?: string
    createdAt: string
  },
): CodevalancheAgentDurableEventLogAuditManifest {
  const auditKeyPath = input.auditKeyPath ? path.resolve(input.auditKeyPath) : paths.auditKeyPath
  fs.mkdirSync(/*turbopackIgnore: true*/ path.dirname(auditKeyPath), { recursive: true })
  const secret = withCodevalancheFileLock({
    lockPath: `${auditKeyPath}.initialize.lock`,
    onHeld: "codevalanche_agent_event_log_audit_key_initialize_lock_held",
    fn: () => {
      if (!fs.existsSync(/*turbopackIgnore: true*/ auditKeyPath)) {
        const createdSecret = randomBytes(32).toString("base64url")
        const tempPath = `${auditKeyPath}.${process.pid}.${randomUUID()}.tmp`
        createExclusiveFileSync(/*turbopackIgnore: true*/ tempPath, `${createdSecret}\n`, { mode: 0o600 })
        try {
          if (fs.existsSync(/*turbopackIgnore: true*/ auditKeyPath)) throw new Error("codevalanche_agent_event_log_audit_key_commit_conflict")
          moveEntrySync(tempPath, auditKeyPath)
        } finally {
          fs.rmSync(/*turbopackIgnore: true*/ tempPath, { force: true })
        }
      }
      return fs.readFileSync(/*turbopackIgnore: true*/ auditKeyPath, "utf8").trim()
    },
  })
  const keyId = hashText(secret).slice(0, 16)
  return {
    mode: "local_hmac_sha256",
    algorithm: "hmac-sha256",
    keyId,
    logId: randomUUID(),
    createdAt: input.createdAt,
    keyStorage: input.auditKeyPath ? "external_file" : "local_file",
    keyPath: input.auditKeyPath ? auditKeyPath : undefined,
  }
}

export function resolveCodevalancheAgentDurableEventLogAuditKeyPath(
  paths: CodevalancheAgentDurableEventLogPaths,
  audit: CodevalancheAgentDurableEventLogAuditManifest,
): string {
  if (audit.keyStorage === "external_file") {
    if (!audit.keyPath) throw new Error("codevalanche_agent_event_log_audit_external_key_path_missing")
    return path.resolve(audit.keyPath)
  }
  return paths.auditKeyPath
}

export function readCodevalancheAgentDurableEventLogAuditSecret(
  paths: CodevalancheAgentDurableEventLogPaths,
  manifest: CodevalancheAgentDurableEventLogManifest,
  expectedKeyId: string,
): string {
  const auditKeyPath = manifest.audit
    ? resolveCodevalancheAgentDurableEventLogAuditKeyPath(paths, manifest.audit)
    : paths.auditKeyPath
  if (!fs.existsSync(/*turbopackIgnore: true*/ auditKeyPath)) throw new Error("codevalanche_agent_event_log_audit_key_missing")
  const secret = fs.readFileSync(/*turbopackIgnore: true*/ auditKeyPath, "utf8").trim()
  if (!secret) throw new Error("codevalanche_agent_event_log_audit_key_empty")
  const keyId = hashText(secret).slice(0, 16)
  if (keyId !== expectedKeyId) throw new Error("codevalanche_agent_event_log_audit_key_id_mismatch")
  return secret
}

export function buildCodevalancheAgentDurableEventAuditEntry(input: {
  paths: CodevalancheAgentDurableEventLogPaths
  manifest: CodevalancheAgentDurableEventLogManifest
  event: CodevalancheAgentEvent
  line: number
  previousMac: string | null
  /**
   * The audit secret, when the caller already read it for this operation.
   * An append signs three records (the audit entry, the head and the
   * transaction journal) inside ONE hold of the append lock; reading the key
   * once and signing all three with it uses the same key the three separate
   * reads returned, with the same keyId check.
   */
  secret?: string
}): CodevalancheAgentDurableEventAuditEntry | null {
  const auditManifest = input.manifest.audit
  if (!auditManifest) return null
  const secret = input.secret ?? readCodevalancheAgentDurableEventLogAuditSecret(input.paths, input.manifest, auditManifest.keyId)
  const unsigned = {
    v: 1 as const,
    line: input.line,
    runId: input.event.runId,
    seq: input.event.seq,
    algorithm: auditManifest.algorithm,
    keyId: auditManifest.keyId,
    eventHash: hashCodevalancheAgentEventLine(JSON.stringify(input.event)),
    previousMac: input.previousMac,
  }
  return {
    ...unsigned,
    mac: signCodevalancheAgentAuditEntry(unsigned, secret),
  }
}

export function buildCodevalancheAgentDurableEventLogHead(input: {
  paths: CodevalancheAgentDurableEventLogPaths
  manifest: CodevalancheAgentDurableEventLogManifest
  eventCount: number
  lastMac: string | null
  eventsBytes: number
  auditBytes: number
  /** See `buildCodevalancheAgentDurableEventAuditEntry`. */
  secret?: string
}): CodevalancheAgentDurableEventLogHead {
  const audit = input.manifest.audit
  if (!audit) throw new Error("codevalanche_agent_event_log_head_requires_signed_manifest")
  const secret = input.secret ?? readCodevalancheAgentDurableEventLogAuditSecret(input.paths, input.manifest, audit.keyId)
  const unsigned = {
    v: 1 as const,
    logId: audit.logId,
    algorithm: audit.algorithm,
    keyId: audit.keyId,
    eventCount: input.eventCount,
    lastMac: input.lastMac,
    eventsBytes: input.eventsBytes,
    auditBytes: input.auditBytes,
  }
  return { ...unsigned, mac: signCodevalancheAgentAuditHead(unsigned, secret) }
}

export function createCodevalancheAgentDurableEventLogRecordMac(input: {
  paths: CodevalancheAgentDurableEventLogPaths
  manifest: CodevalancheAgentDurableEventLogManifest
  domain: string
  payload: unknown
  /** See `buildCodevalancheAgentDurableEventAuditEntry`. */
  secret?: string
}): string {
  const audit = input.manifest.audit
  if (!audit) throw new Error("codevalanche_agent_event_log_record_mac_requires_signed_manifest")
  const secret = input.secret ?? readCodevalancheAgentDurableEventLogAuditSecret(input.paths, input.manifest, audit.keyId)
  return createHmac("sha256", secret)
    .update(stableStringify({ domain: input.domain, payload: input.payload }))
    .digest("hex")
}

export function verifyCodevalancheAgentDurableEventLogRecordMac(input: {
  paths: CodevalancheAgentDurableEventLogPaths
  manifest: CodevalancheAgentDurableEventLogManifest
  domain: string
  payload: unknown
  mac: string
}): boolean {
  if (!/^[a-f0-9]{64}$/.test(input.mac)) return false
  const expected = createCodevalancheAgentDurableEventLogRecordMac(input)
  return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(input.mac, "hex"))
}

/** The exact bytes `writeCodevalancheAgentDurableEventLogHeadAtomic` writes for a head object. */
export function serializeCodevalancheAgentDurableEventLogHead(head: CodevalancheAgentDurableEventLogHead): string {
  return `${JSON.stringify(head, null, 2)}\n`
}

export function writeCodevalancheAgentDurableEventLogHeadAtomic(
  headPath: string,
  contents: CodevalancheAgentDurableEventLogHead | string,
): void {
  runCodevalancheDurableStepsSync(writeCodevalancheAgentDurableEventLogHeadAtomicSteps(headPath, contents))
}

/** The head write with its fsync yielded (codevalancheAgentDurableSteps.ts). */
export function* writeCodevalancheAgentDurableEventLogHeadAtomicSteps(
  headPath: string,
  contents: CodevalancheAgentDurableEventLogHead | string,
): CodevalancheDurableSteps<void> {
  const serialized = typeof contents === "string" ? contents : serializeCodevalancheAgentDurableEventLogHead(contents)
  const tempPath = `${headPath}.${process.pid}.${randomUUID()}.tmp`
  let handle: number | null = openHeadTemporaryFile(tempPath, headPath)
  let published = false
  try {
    writeAllToDescriptorSync(handle, serialized)
    yield { fsync: handle }
    closeCodevalancheDurableHandle(handle)
    handle = null
    moveEntrySync(tempPath, headPath)
    published = true
  } finally {
    if (handle !== null) closeCodevalancheDurableHandle(handle)
    // A temporary name is created `wx` under a fresh UUID, so after a
    // successful rename it no longer exists; only a failed publish leaves one.
    if (!published) fs.rmSync(/*turbopackIgnore: true*/ tempPath, { force: true })
  }
}

/**
 * Creates the head's temporary file, and its directory only when that is
 * missing. The directory used to be `mkdir -p`'d before EVERY head and anchor
 * write (two per append); it exists on every write after the first, and a
 * missing one -- a fresh anchor directory, or one removed under the journal --
 * is still created before the temporary file, as before.
 */
function openHeadTemporaryFile(tempPath: string, headPath: string): number {
  try {
    return openScratchFileSync(/*turbopackIgnore: true*/ tempPath, "wx", 0o600)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error
  }
  fs.mkdirSync(/*turbopackIgnore: true*/ path.dirname(headPath), { recursive: true })
  return openScratchFileSync(/*turbopackIgnore: true*/ tempPath, "wx", 0o600)
}

export function readCodevalancheAgentDurableEventAuditEntriesFromFile(
  auditPath: string,
): CodevalancheAgentDurableEventAuditEntry[] {
  if (!fs.existsSync(/*turbopackIgnore: true*/ auditPath)) return []
  // Lot G — G2 (REL-01): streamed line by line, never decoded as one string.
  const entries: CodevalancheAgentDurableEventAuditEntry[] = []
  scanCodevalancheAgentDurableEventLogJsonl({
    filePath: auditPath,
    visit: (line) => { entries.push(parseCodevalancheAgentAuditLine(line.text, line.lineNumber)) },
  })
  return entries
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

function signCodevalancheAgentAuditEntry(entry: Omit<CodevalancheAgentDurableEventAuditEntry, "mac">, secret: string): string {
  return createHmac("sha256", secret).update(stableStringify(entry)).digest("hex")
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

