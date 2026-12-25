/**
 * Where connector sign-ins are kept: `<profile>/harness-private/connector-tokens.json`.
 *
 * `harness-private` is on the shell's list of profile directories made
 * owner-only at boot (`PRIVATE_PROFILE_DIRECTORIES`,
 * `desktop/native/rust/codevalanche-account-credential-authority/src/profile_acl.rs`),
 * the same directory lane P keeps MCP secret values and the per-run Claude
 * `mcp.json` in. Tokens are never written to `plugins-registry.json` — not even
 * as a blanked header name — nor to a log, a run trace, a URL or a command line.
 *
 * The profile is `CODEVALANCHE_DESKTOP_USER_DATA_DIR` and nothing else. There is
 * deliberately no fallback to a default per-user folder: a process that was not
 * told which profile it serves (a test, a stray dev shell) has no sign-ins,
 * rather than someone else's.
 *
 * Every read-modify-write goes through one in-process lock, and the file is
 * replaced atomically (temporary file in the same directory, flushed to disk,
 * then rename).
 *
 * At rest (Windows) the client secret, access token and refresh token are
 * encrypted with the custody the model API keys use (OSCrypt v10 / DPAPI, see
 * `codevalancheDesktopSecretAtRest.ts`). A store an older build wrote in
 * plaintext is still read, and is rewritten encrypted on that read — one
 * atomic rename, after the encrypted values were decrypted back and compared,
 * so a crash at any point leaves either the old readable file or the new one.
 * macOS and Linux use the packaged authority (Keychain, Secret Service); when it
 * is missing or locked the write is refused, never made in plaintext.
 */

import { mkdir, readFile, rm } from "node:fs/promises"
import path from "node:path"

import { quarantineUnreadableFile, writeFileAtomicDurable } from "../../desktop/bridge/durable-file-io.mjs"
import type { CodevalancheConnectorClientAuthMethod } from "./codevalancheDesktopConnectorOAuth.ts"
import {
  CODEVALANCHE_SECRET_AT_REST_FIELD,
  isCodevalancheEncryptedValue,
  protectCodevalancheSecretsVerified,
  resolveCodevalancheSecretProtector,
  type CodevalancheSecretProtector,
} from "./codevalancheDesktopSecretAtRest.ts"
import { isRecord } from "../isRecord.ts"

const CODEVALANCHE_CONNECTOR_STORE_FORMAT = "codevalanche.connector-tokens/1"
export const CODEVALANCHE_CONNECTOR_STORE_DIRECTORY_NAME = "harness-private"
const CODEVALANCHE_CONNECTOR_STORE_FILE_NAME = "connector-tokens.json"

type CodevalancheConnectorRecordState = "connected" | "needs_sign_in"

export type CodevalancheConnectorRecord = Readonly<{
  connectorId: string
  /** The plugin registry row this sign-in belongs to. */
  entryId: string
  /** The MCP endpoint; the token is sent to this URL and no other. */
  resourceUrl: string
  /** RFC 8707 value sent with every token request. */
  resource: string
  issuer: string
  tokenEndpoint: string
  revocationEndpoint: string | null
  clientId: string
  clientSecret: string | null
  tokenEndpointAuthMethod: CodevalancheConnectorClientAuthMethod
  scopes: readonly string[]
  accessToken: string | null
  refreshToken: string | null
  /** ISO time, or null when the service did not say when the token ends. */
  expiresAt: string | null
  accountLabel: string | null
  connectedAt: string
  updatedAt: string
  state: CodevalancheConnectorRecordState
}>

type CodevalancheConnectorStoreRecords = Readonly<Record<string, CodevalancheConnectorRecord>>

export type CodevalancheConnectorStoreRead =
  | Readonly<{ ok: true; records: CodevalancheConnectorStoreRecords }>
  | Readonly<{ ok: false; reason: "unavailable" | "unreadable" | "malformed" }>

export type CodevalancheConnectorStoreDeps = {
  readonly env?: NodeJS.ProcessEnv
  readonly readText?: (filePath: string) => Promise<string>
  readonly writeText?: (filePath: string, contents: string) => Promise<void>
  readonly removeFile?: (filePath: string) => Promise<void>
  /**
   * Encrypts the secret fields at rest. Omitted: the platform default (DPAPI on
   * Windows, the packaged authority elsewhere). `null`: plaintext, the
   * pre-encryption behaviour.
   */
  readonly secretProtector?: CodevalancheSecretProtector | null
}

/** The record fields that are credentials and are encrypted at rest. */
const CODEVALANCHE_CONNECTOR_SECRET_FIELDS = ["clientSecret", "accessToken", "refreshToken"] as const

function resolveProtector(deps: CodevalancheConnectorStoreDeps): CodevalancheSecretProtector | null {
  return deps.secretProtector !== undefined ? deps.secretProtector : resolveCodevalancheSecretProtector(deps.env ?? process.env)
}

export function resolveCodevalancheConnectorStorePath(env: NodeJS.ProcessEnv = process.env): string | null {
  const userDataDir = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  if (!userDataDir || !path.isAbsolute(userDataDir)) return null
  // The ignore marks this runtime path for the Next file tracer (see
  // codevalancheDesktopClaudePermissionBridge.ts): it is a profile file, not a
  // build input.
  const profileRoot = path.resolve(userDataDir)
  return path.join(/*turbopackIgnore: true*/ profileRoot, CODEVALANCHE_CONNECTOR_STORE_DIRECTORY_NAME, CODEVALANCHE_CONNECTOR_STORE_FILE_NAME)
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null
}

function normalizeRecord(value: unknown): CodevalancheConnectorRecord | null {
  if (!isRecord(value)) return null
  const connectorId = readString(value.connectorId)
  const entryId = readString(value.entryId)
  const resourceUrl = readString(value.resourceUrl)
  const resource = readString(value.resource)
  const issuer = readString(value.issuer)
  const tokenEndpoint = readString(value.tokenEndpoint)
  const clientId = readString(value.clientId)
  const method = value.tokenEndpointAuthMethod
  if (!connectorId || !entryId || !resourceUrl || !resource || !issuer || !tokenEndpoint || !clientId) return null
  if (method !== "none" && method !== "client_secret_basic" && method !== "client_secret_post") return null
  const state = value.state === "needs_sign_in" ? "needs_sign_in" : "connected"
  return {
    connectorId,
    entryId,
    resourceUrl,
    resource,
    issuer,
    tokenEndpoint,
    revocationEndpoint: readString(value.revocationEndpoint),
    clientId,
    clientSecret: readString(value.clientSecret),
    tokenEndpointAuthMethod: method,
    scopes: Array.isArray(value.scopes) ? value.scopes.filter((scope): scope is string => typeof scope === "string") : [],
    accessToken: readString(value.accessToken),
    refreshToken: readString(value.refreshToken),
    expiresAt: readString(value.expiresAt),
    accountLabel: readString(value.accountLabel),
    connectedAt: readString(value.connectedAt) ?? new Date(0).toISOString(),
    updatedAt: readString(value.updatedAt) ?? new Date(0).toISOString(),
    // A record with no token left cannot be "connected", whatever it says.
    state: state === "connected" && !readString(value.accessToken) && !readString(value.refreshToken) ? "needs_sign_in" : state,
  }
}

function parseStoreJson(raw: string): Record<string, unknown> | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(parsed) || parsed.format !== CODEVALANCHE_CONNECTOR_STORE_FORMAT || !isRecord(parsed.connectors)) return null
  return parsed.connectors
}

function recordsFromConnectors(connectors: Record<string, unknown>): CodevalancheConnectorStoreRecords {
  const records: Record<string, CodevalancheConnectorRecord> = {}
  for (const [id, value] of Object.entries(connectors)) {
    const record = normalizeRecord(value)
    if (record && record.connectorId === id) records[id] = record
  }
  return records
}

function serializeCodevalancheConnectorStore(records: CodevalancheConnectorStoreRecords): string {
  return `${JSON.stringify({ format: CODEVALANCHE_CONNECTOR_STORE_FORMAT, connectors: records }, null, 2)}\n`
}

type OpenedStore =
  | Readonly<{ ok: true; records: CodevalancheConnectorStoreRecords; plaintextSecrets: boolean }>
  | Readonly<{ ok: false; reason: "unreadable" | "malformed" }>

/**
 * Decrypts the stored text. When DPAPI or the key cannot be used the whole
 * store is `unreadable` — never "signed out": an update refuses an unreadable
 * store, so a token is not overwritten because this process could not read it.
 * One value the key definitively cannot decrypt only signs its connector out.
 */
async function openStoreText(raw: string, protector: CodevalancheSecretProtector | null): Promise<OpenedStore> {
  const connectors = parseStoreJson(raw)
  if (!connectors) return { ok: false, reason: "malformed" }
  const sealed: Array<{ target: Record<string, unknown>; field: string; blob: string }> = []
  let plaintextSecrets = false
  const opened: Record<string, unknown> = {}
  for (const [id, value] of Object.entries(connectors)) {
    if (!isRecord(value)) {
      opened[id] = value
      continue
    }
    const copy: Record<string, unknown> = { ...value }
    for (const field of CODEVALANCHE_CONNECTOR_SECRET_FIELDS) {
      const stored = copy[field]
      if (id === "supabase" && typeof stored === "string" && stored.length > 0) return { ok: false, reason: "unreadable" }
      if (isCodevalancheEncryptedValue(stored)) sealed.push({ target: copy, field, blob: stored.encryptedBase64 })
      else if (typeof stored === "string" && stored.length > 0) plaintextSecrets = true
    }
    opened[id] = copy
  }
  if (sealed.length > 0) {
    if (!protector) return { ok: false, reason: "unreadable" }
    let clear: Array<string | null>
    try {
      // A value this account's key definitively cannot decrypt (a profile
      // copied from another user or machine) is dropped on its own: that
      // connector asks to sign in again and every other one stays intact. A
      // failure that says nothing about the value (DPAPI down, no key yet)
      // still makes the whole store unreadable, so nothing is overwritten.
      clear = protector.unprotectEach
        ? await protector.unprotectEach(sealed.map((entry) => entry.blob))
        : await protector.unprotect(sealed.map((entry) => entry.blob))
    } catch {
      return { ok: false, reason: "unreadable" }
    }
    if (clear.length !== sealed.length) return { ok: false, reason: "unreadable" }
    for (const [index, entry] of sealed.entries()) entry.target[entry.field] = clear[index]
  }
  return { ok: true, records: recordsFromConnectors(opened), plaintextSecrets }
}

/** The text written to disk: secret fields encrypted when there is a protector. */
async function sealStoreText(
  records: CodevalancheConnectorStoreRecords,
  protector: CodevalancheSecretProtector | null,
): Promise<string> {
  if (!protector && records.supabase) throw new Error("supabase_encryption_unavailable")
  if (!protector) return serializeCodevalancheConnectorStore(records)
  const plaintexts: string[] = []
  const slots: Array<{ target: Record<string, unknown>; field: string }> = []
  const connectors: Record<string, Record<string, unknown>> = {}
  for (const [id, record] of Object.entries(records)) {
    const copy: Record<string, unknown> = { ...record }
    for (const field of CODEVALANCHE_CONNECTOR_SECRET_FIELDS) {
      const value = record[field]
      if (typeof value === "string" && value.length > 0) {
        plaintexts.push(value)
        slots.push({ target: copy, field })
      }
    }
    connectors[id] = copy
  }
  const blobs = await protectCodevalancheSecretsVerified(protector, plaintexts)
  for (const [index, slot] of slots.entries()) slot.target[slot.field] = { [CODEVALANCHE_SECRET_AT_REST_FIELD]: blobs[index] }
  return `${JSON.stringify({ format: CODEVALANCHE_CONNECTOR_STORE_FORMAT, connectors }, null, 2)}\n`
}

function isAbsence(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return code === "ENOENT" || code === "ENOTDIR"
}

type StoreReadOpened =
  | Readonly<{ ok: true; records: CodevalancheConnectorStoreRecords; plaintextSecrets: boolean }>
  | Readonly<{ ok: false; reason: "unavailable" | "unreadable" | "malformed" }>

async function readStoreOpened(deps: CodevalancheConnectorStoreDeps): Promise<StoreReadOpened> {
  const storePath = resolveCodevalancheConnectorStorePath(deps.env ?? process.env)
  if (!storePath) return { ok: false, reason: "unavailable" }
  let raw: string
  try {
    raw = await (deps.readText ?? ((filePath: string) => readFile(filePath, "utf8")))(storePath)
  } catch (error) {
    return isAbsence(error) ? { ok: true, records: {}, plaintextSecrets: false } : { ok: false, reason: "unreadable" }
  }
  return openStoreText(raw, resolveProtector(deps))
}

/**
 * The plaintext-to-encrypted migration, under the store lock. It re-reads the
 * file (another writer may have migrated it already) and replaces it in one
 * atomic rename with values that were verified to decrypt back. Any failure
 * leaves the plaintext file as it was, readable; the next read tries again.
 */
const MIGRATIONS_KEY = Symbol.for("codevalanche.desktop.connector.migrations")

function migrationsInFlight(): Set<string> {
  const holder = globalThis as unknown as Record<symbol, Set<string> | undefined>
  let table = holder[MIGRATIONS_KEY]
  if (!table) {
    table = new Set()
    holder[MIGRATIONS_KEY] = table
  }
  return table
}

async function migratePlaintextStore(deps: CodevalancheConnectorStoreDeps): Promise<void> {
  const protector = resolveProtector(deps)
  if (!protector) return
  const storePath = resolveCodevalancheConnectorStorePath(deps.env ?? process.env)
  if (!storePath) return
  // One migration per store at a time: a read that finds one already running
  // (possibly stuck on DPAPI) returns its plaintext answer instead of queueing
  // behind it on the store lock.
  const inFlight = migrationsInFlight()
  if (inFlight.has(storePath)) return
  inFlight.add(storePath)
  try {
    await withCodevalancheConnectorLock("store", async () => {
      const current = await readStoreOpened(deps)
      if (!current.ok || !current.plaintextSecrets) return
      const contents = await sealStoreText(current.records, protector)
      await (deps.writeText ?? writeStoreFile)(storePath, contents)
    }).catch(() => undefined)
  } finally {
    inFlight.delete(storePath)
  }
}

export async function readCodevalancheConnectorStore(
  deps: CodevalancheConnectorStoreDeps = {},
): Promise<CodevalancheConnectorStoreRead> {
  const read = await readStoreOpened(deps)
  if (!read.ok) return read
  if (read.plaintextSecrets) await migratePlaintextStore(deps)
  return { ok: true, records: read.records }
}

async function writeStoreFile(storePath: string, contents: string): Promise<void> {
  // 0o700/0o600 apply on POSIX only; on Windows the shell's owner-only ACL on
  // `harness-private` is what keeps other accounts out.
  await mkdir(path.dirname(storePath), { recursive: true, mode: 0o700 })
  // The bytes are flushed before the rename (and the directory after it): a
  // power cut must not leave an empty or zero-filled store behind, which the
  // next update would read as malformed.
  await writeFileAtomicDurable(storePath, contents, { mode: 0o600 })
}

// ---------------------------------------------------------------------------
// Locks: one per key, in this process, shared by every module instance
// ---------------------------------------------------------------------------

const LOCKS_KEY = Symbol.for("codevalanche.desktop.connector.locks")

function lockTable(): Map<string, Promise<void>> {
  const holder = globalThis as unknown as Record<symbol, Map<string, Promise<void>> | undefined>
  let table = holder[LOCKS_KEY]
  if (!table) {
    table = new Map()
    holder[LOCKS_KEY] = table
  }
  return table
}

/**
 * Runs `task` after every earlier task on `key` has finished. Held on
 * `globalThis` because Next.js may load this module once per route bundle, and
 * the launch (agent route) and the Plugins page (connectors route) must queue
 * on the SAME lock.
 */
export async function withCodevalancheConnectorLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const table = lockTable()
  const previous = table.get(key) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  const chained = previous.then(() => current)
  table.set(key, chained)
  try {
    await previous
    return await task()
  } finally {
    release()
    if (table.get(key) === chained) table.delete(key)
  }
}

/**
 * True while any task holds or waits for `key`: the last one to finish clears
 * the entry. Lets a caller that may skip its work (the plugin registry's
 * at-rest migration) decline instead of queueing behind a holder.
 */
export function isCodevalancheConnectorLockBusy(key: string): boolean {
  return lockTable().has(key)
}

export type CodevalancheConnectorStoreUpdate =
  | Readonly<{ ok: true; records: CodevalancheConnectorStoreRecords }>
  | Readonly<{ ok: false; reason: "unavailable" | "unreadable" | "write_failed" }>

/**
 * Read, change, write — under the store lock. A store that is malformed is
 * replaced by the change (it can hold nothing usable, and the person asked for
 * a sign-in or a disconnect), after its bytes are kept aside beside it
 * (`connector-tokens.json.corrupt-*`); one that cannot be read, or set aside,
 * is left alone.
 */
export async function updateCodevalancheConnectorStore(
  mutate: (records: Record<string, CodevalancheConnectorRecord>) => void,
  deps: CodevalancheConnectorStoreDeps = {},
): Promise<CodevalancheConnectorStoreUpdate> {
  return withCodevalancheConnectorLock("store", async () => {
    const storePath = resolveCodevalancheConnectorStorePath(deps.env ?? process.env)
    if (!storePath) return { ok: false, reason: "unavailable" } as const
    // Read WITHOUT the migration: this already holds the store lock, and the
    // write below seals every value anyway.
    const current = await readStoreOpened(deps)
    if (!current.ok && current.reason !== "malformed") return { ok: false, reason: current.reason } as const
    const records: Record<string, CodevalancheConnectorRecord> = { ...(current.ok ? current.records : {}) }
    mutate(records)
    try {
      if (!current.ok) {
        await quarantineUnreadableFile(storePath).catch((error: unknown) => {
          if (!isAbsence(error)) throw error
        })
      }
      if (Object.keys(records).length === 0) {
        await (deps.removeFile ?? ((filePath: string) => rm(filePath, { force: true })))(storePath)
      } else {
        await (deps.writeText ?? writeStoreFile)(storePath, await sealStoreText(records, resolveProtector(deps)))
      }
    } catch {
      return { ok: false, reason: "write_failed" } as const
    }
    return { ok: true, records } as const
  })
}
