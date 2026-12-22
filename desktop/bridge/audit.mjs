/**
 * Codevalanche Bridge — append-only audit chain for bridge writes.
 *
 * Modeled on the staged-install update audit (the Electron staged-install.cjs,
 * deleted with the shell; ported to
 * desktop/src-tauri/src/commands/authorities/update_receipts.rs):
 * a JSONL file where every entry carries the sha256 of its own unsigned content
 * plus the hash of the previous entry. Editing, reordering or deleting a line
 * shows on read (`chainValid: false`); the phone's audit view carries that flag.
 *
 * The log is a record, never a gate (item 28): an append never re-verifies the
 * file and never refuses. It links to the last entry that parses, and a line a
 * crash or power cut left half-written is skipped on read and on append, so one
 * torn write cannot stop every later entry. The key-less hash proves nothing
 * against someone who can rewrite the file; it only makes edits visible.
 *
 * The chain records AUTHENTICATED companion actions and desktop-user device
 * management: device_paired, device_revoked, scopes_changed, write_relayed,
 * write_detached, write_refused (with its refusal code), replay_refused, and
 * writes_gate_changed (the desktop user flipping the global companion-writes
 * gate — the decision that turns the bridge from mirror to write channel).
 * Unauthenticated LAN probes are deliberately NOT recorded here — an attacker
 * without a device secret must not be able to grow this file — they stay in the
 * operator log.
 *
 * Entry shape (schema codevalanche-mobile-bridge-audit-v1):
 *   { schema, at, deviceId, routeId, runId?, decision?, outcome, previousHash, sha256 }
 * `sha256` covers every other field; `previousHash` is the previous entry's
 * `sha256` (null for the first entry).
 */
import { createHash } from "node:crypto"
import { appendFile, mkdir, readFile } from "node:fs/promises"
import { dirname } from "node:path"

export const BRIDGE_AUDIT_SCHEMA = "codevalanche-mobile-bridge-audit-v1"

/** The read IPC never returns more than this many entries. */
export const BRIDGE_AUDIT_READ_LIMIT = 200

/** The closed outcome vocabulary. An unknown outcome is refused at append. */
export const BRIDGE_AUDIT_OUTCOMES = Object.freeze([
  "device_paired",
  "device_revoked",
  "scopes_changed",
  "write_relayed",
  "write_detached",
  "write_refused",
  "write_unknown",
  "replay_refused",
  "writes_gate_changed",
  // A PC the owner allowed on this PC (phase 2, 18 Dec 2026).
  "device_approved",
])

/** Hash an entry's unsigned content (everything except `sha256`). */
export function hashBridgeAuditEntry(unsigned) {
  return createHash("sha256").update(JSON.stringify(unsigned), "utf8").digest("hex")
}

/**
 * Verify a parsed entry list is an intact chain. Returns `{ok: true, tailHash}`
 * or `{ok: false, index, reason}` naming the FIRST entry that breaks the chain.
 * Pure — used by both append (refuse to extend a broken chain) and read
 * (report tampering to the operator).
 */
export function verifyBridgeAuditChain(entries) {
  let previousHash = null
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { ok: false, index, reason: "entry_not_object" }
    }
    const { sha256, ...unsigned } = entry
    if (
      entry.schema !== BRIDGE_AUDIT_SCHEMA
      || entry.previousHash !== previousHash
      || sha256 !== hashBridgeAuditEntry(unsigned)
    ) {
      return { ok: false, index, reason: "chain_broken" }
    }
    previousHash = sha256
  }
  return { ok: true, tailHash: previousHash }
}

/** The entries of a log text. A line that does not parse (torn by a crash) is skipped. */
function parseAuditLines(text) {
  const entries = []
  for (const line of String(text).split(/\r?\n/u)) {
    if (!line) continue
    try {
      entries.push(JSON.parse(line))
    } catch {
      // half-written by a crash: not an entry
    }
  }
  return entries
}

/**
 * Create the bridge audit log bound to one JSONL path.
 *
 * `append` is serialised through an internal tail so two concurrent writes can
 * never interleave. It reads the file only to find the hash to link to and
 * whether a torn line needs a line break before the new entry.
 */
export function createBridgeAuditLog({ auditPath, now = Date.now, readFileImpl = readFile, appendFileImpl = appendFile, mkdirImpl = mkdir } = {}) {
  if (typeof auditPath !== "string" || !auditPath) throw new Error("audit_path_invalid")
  let tail = Promise.resolve()
  let lastAppendAt = null

  async function loadText() {
    try {
      return await readFileImpl(auditPath, "utf8")
    } catch (error) {
      if (error && error.code === "ENOENT") return ""
      throw error
    }
  }
  const loadEntries = async () => parseAuditLines(await loadText())

  async function append(fields = {}) {
    const write = async () => {
      if (!BRIDGE_AUDIT_OUTCOMES.includes(fields.outcome)) throw new Error("audit_outcome_unknown")
      if (fields.operationId !== undefined && (typeof fields.operationId !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/u.test(fields.operationId))) throw new Error("audit_operation_id_invalid")
      const text = await loadText()
      const last = parseAuditLines(text).filter((entry) => entry && typeof entry === "object" && !Array.isArray(entry)).at(-1)
      const unsigned = {
        schema: BRIDGE_AUDIT_SCHEMA,
        at: now(),
        deviceId: typeof fields.deviceId === "string" ? fields.deviceId : "",
        routeId: typeof fields.routeId === "string" ? fields.routeId : "",
        ...(typeof fields.operationId === "string" ? { operationId: fields.operationId } : {}),
        ...(typeof fields.runId === "string" && fields.runId ? { runId: fields.runId } : {}),
        ...(typeof fields.decision === "string" && fields.decision ? { decision: fields.decision } : {}),
        outcome: fields.outcome,
        previousHash: typeof last?.sha256 === "string" ? last.sha256 : null,
      }
      const entry = { ...unsigned, sha256: hashBridgeAuditEntry(unsigned) }
      const separator = text && !text.endsWith("\n") ? "\n" : ""
      await mkdirImpl(dirname(auditPath), { recursive: true })
      await appendFileImpl(auditPath, `${separator}${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 })
      lastAppendAt = unsigned.at
      return entry
    }
    const queued = tail.catch(() => undefined).then(write)
    tail = queued.then(() => undefined, () => undefined)
    return queued
  }

  /**
   * Read the last `limit` entries (bounded by {@link BRIDGE_AUDIT_READ_LIMIT}),
   * with whether the chain over every entry is intact. A broken chain still
   * returns the entries and says so.
   */
  async function read(limit = BRIDGE_AUDIT_READ_LIMIT) {
    const bounded = Math.max(1, Math.min(Number(limit) || BRIDGE_AUDIT_READ_LIMIT, BRIDGE_AUDIT_READ_LIMIT))
    let entries
    try {
      entries = await loadEntries()
    } catch {
      return { ok: false, error: "audit_unreadable", entries: [], total: 0, chainValid: false }
    }
    const chain = verifyBridgeAuditChain(entries)
    return {
      ok: chain.ok,
      entries: entries.slice(-bounded).filter((entry) => entry && typeof entry === "object"),
      total: entries.length,
      chainValid: chain.ok,
      ...(chain.ok ? {} : { corruptIndex: chain.index, error: "audit_chain_invalid" }),
    }
  }

  return {
    append,
    read,
    get lastAppendAt() {
      return lastAppendAt
    },
  }
}

/**
 * CV-002: the audit `decision` for a phone's live permission change, from the
 * body the route already rebuilt from validated parts. Accountability only.
 */
export function readPermissionAuditDecision(body) {
  const permission = body?.permission
  if (!permission || typeof permission.contractId !== "string" || typeof permission.value !== "string") return {}
  return { decision: `permission:${permission.contractId.slice(0, 48)}:${permission.value.slice(0, 48)}` }
}
