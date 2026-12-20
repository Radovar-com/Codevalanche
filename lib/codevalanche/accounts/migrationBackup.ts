import { createHash, randomUUID } from "node:crypto"
import { createReadStream } from "node:fs"
import * as fs from "node:fs/promises"
import * as path from "node:path"
import { copyFileStreamingDurable, createExclusiveFile, moveEntry, writeFileAtomicDurable } from "../../../desktop/bridge/durable-file-io.mjs"

import {
  runCodevalancheAccountsMigrations,
  type AccountsSqlClient,
  type CodevalancheAccountsMigration,
} from "./migrationRunner.ts"

/**
 * Pre-migration backup, verification, retention and the resumable migration
 * intent for the Codevalanche accounts database.
 *
 * The migration runner (migrationRunner.ts) is transactional PER MIGRATION, so
 * a failure in migration k leaves migrations 1..k-1 committed. That is a legal
 * database state but a half-state for the product: nothing on disk says what
 * was being attempted, and nothing anywhere holds the pre-migration content.
 * This module supplies the two missing halves:
 *
 *   backup  — a digest-sealed capture taken BEFORE the first DDL statement,
 *             published by an atomic directory rename so an interrupted capture
 *             can never be mistaken for a complete one.
 *   intent  — a ledger written BEFORE the first DDL and cleared only after the
 *             sequence completes, naming the backup, the schema version it was
 *             taken at, and exactly which migrations have landed. A cluster
 *             found with a present intent is RESUMABLE.
 *
 * The intent idiom deliberately matches workspaceCheckpointRestoreIntent.ts:
 * write-before-effect, temp file + fsync + rename, and a corrupt ledger read as
 * an UNFINISHED operation rather than as "nothing in progress". Two different
 * shapes for the same problem in one repo would be a second thing to reason
 * about, so there is only one.
 *
 * Every refusal here is typed and raised BEFORE the side effect it guards.
 */

const BACKUP_MANIFEST_FORMAT = "codevalanche-accounts-migration-backup/v1"
const LEGACY_BACKUP_MANIFEST_FORMAT = "creator-accounts-migration-backup/v1"
const INTENT_FORMAT = "codevalanche-accounts-migration-intent/v1"
const LEGACY_INTENT_FORMAT = "creator-accounts-migration-intent/v1"
const MANIFEST_FILE = "manifest.json"
const DUMP_FILE = "dump.sql"
const INTENT_FILE = "migration-intent.json"
const BACKUP_ID_PREFIX = "cambk_"
const PENDING_PREFIX = ".pending-"
const SHA256_PATTERN = /^[a-f0-9]{64}$/
const BACKUP_ID_PATTERN = /^cambk_[a-f0-9]{32}$/
/** Schema version label used when no migration has ever been recorded. */
const CODEVALANCHE_ACCOUNTS_EMPTY_SCHEMA_VERSION = "0000_empty"

/**
 * Headroom multiplier over the estimated dump size. A migration needs room for
 * the dump AND for the rewrites/WAL its own DDL generates, and a restore later
 * needs room for a second copy. One dump-size of free space is not enough.
 */
const CODEVALANCHE_ACCOUNTS_BACKUP_SPACE_FACTOR = 3
/** Absolute floor, so a tiny database still refuses on a nearly-full volume. */
export const CODEVALANCHE_ACCOUNTS_BACKUP_SPACE_FLOOR_BYTES = 64 * 1024 * 1024

export type CodevalancheAccountsMigrationBackupRefusalCode =
  | "backup_root_unusable"
  | "backup_insufficient_space"
  | "backup_capture_failed"
  | "backup_empty"
  | "backup_missing"
  | "backup_manifest_invalid"
  | "backup_digest_mismatch"
  | "backup_id_invalid"
  | "restore_destination_occupied"
  | "restore_write_mismatch"
  | "retention_keep_invalid"
  | "retention_would_remove_only_copy"
  | "migration_intent_corrupt"
  | "migration_intent_diverged"
  | "emptiness_probe_unusable"

/** Typed refusal. Every throw on this surface carries one of the codes above. */
export class CodevalancheAccountsMigrationBackupRefusal extends Error {
  code: CodevalancheAccountsMigrationBackupRefusalCode

  constructor(code: CodevalancheAccountsMigrationBackupRefusalCode, detail?: string) {
    super(detail ? `${code}: ${detail}` : code)
    this.name = "CodevalancheAccountsMigrationBackupRefusal"
    this.code = code
  }
}

function refuse(
  code: CodevalancheAccountsMigrationBackupRefusalCode,
  detail?: string,
): never {
  throw new CodevalancheAccountsMigrationBackupRefusal(code, detail)
}

export interface CodevalancheAccountsMigrationBackupManifest {
  format: typeof BACKUP_MANIFEST_FORMAT
  backupId: string
  createdAt: string
  /** A non-secret label. A connection string must never reach this field. */
  databaseLabel: string
  schemaVersion: string
  recordedMigrations: string[]
  dumpFile: string
  bytes: number
  sha256: string
  manifestSha256: string
}

export interface CodevalancheAccountsMigrationIntent {
  format: typeof INTENT_FORMAT
  status: "in-flight" | "applied"
  backupId: string
  backupSha256: string
  fromSchemaVersion: string
  /** Migrations planned for this run, in the order the runner will apply them. */
  pending: string[]
  /** Migrations whose COMMIT has been observed, in application order. */
  applied: string[]
  createdAt: string
}

export type CodevalancheAccountsMigrationIntentReadResult =
  | { status: "absent" }
  | { status: "present"; intent: CodevalancheAccountsMigrationIntent }
  | { status: "corrupt" }

// ---------------------------------------------------------------------------
// Space preflight
// ---------------------------------------------------------------------------

export function computeCodevalancheAccountsBackupRequiredBytes(estimatedDumpBytes: number): number {
  if (!Number.isFinite(estimatedDumpBytes) || estimatedDumpBytes < 0) {
    refuse("backup_root_unusable", "estimated dump size is not a non-negative number")
  }
  return Math.max(
    Math.ceil(estimatedDumpBytes) * CODEVALANCHE_ACCOUNTS_BACKUP_SPACE_FACTOR,
    CODEVALANCHE_ACCOUNTS_BACKUP_SPACE_FLOOR_BYTES,
  )
}

/** The deepest ancestor of `target` that exists, so free space can be probed
 *  without creating anything first. */
async function resolveExistingAncestorDirectory(target: string): Promise<string> {
  let current = path.resolve(target)
  for (;;) {
    try {
      const stats = await fs.stat(current)
      if (stats.isDirectory()) return current
      refuse("backup_root_unusable", `${current} is not a directory`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        if (error instanceof CodevalancheAccountsMigrationBackupRefusal) throw error
        refuse("backup_root_unusable", (error as Error).message)
      }
    }
    const parent = path.dirname(current)
    if (parent === current) refuse("backup_root_unusable", `no existing ancestor for ${target}`)
    current = parent
  }
}

export async function probeCodevalancheAccountsBackupFreeBytes(directory: string): Promise<number> {
  const probeRoot = await resolveExistingAncestorDirectory(directory)
  const stats = await fs.statfs(probeRoot)
  const free = Number(stats.bavail) * Number(stats.bsize)
  if (!Number.isFinite(free) || free < 0) {
    refuse("backup_root_unusable", `unreadable free space for ${probeRoot}`)
  }
  return free
}

export interface CodevalancheAccountsBackupSpacePlan {
  requiredBytes: number
  freeBytes: number
}

/**
 * Refuses BEFORE any directory is created or any byte is captured. This is the
 * only place that decides a migration may proceed to touch the disk at all.
 */
export async function planCodevalancheAccountsMigrationBackup(input: {
  backupRoot: string
  estimatedDumpBytes: number
  freeBytes?: number | ((directory: string) => Promise<number>)
}): Promise<CodevalancheAccountsBackupSpacePlan> {
  const requiredBytes = computeCodevalancheAccountsBackupRequiredBytes(input.estimatedDumpBytes)
  const freeBytes = typeof input.freeBytes === "number"
    ? input.freeBytes
    : await (input.freeBytes ?? probeCodevalancheAccountsBackupFreeBytes)(input.backupRoot)
  if (!Number.isFinite(freeBytes) || freeBytes < 0) {
    refuse("backup_root_unusable", "free space probe returned a non-number")
  }
  if (freeBytes < requiredBytes) {
    refuse(
      "backup_insufficient_space",
      `need ${requiredBytes} bytes, have ${freeBytes}`,
    )
  }
  return { requiredBytes, freeBytes }
}

// ---------------------------------------------------------------------------
// Capture
// ---------------------------------------------------------------------------

async function sha256File(filePath: string): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash("sha256")
  let bytes = 0
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath)
    stream.on("data", (chunk) => {
      bytes += chunk.length
      hash.update(chunk)
    })
    stream.on("error", reject)
    stream.on("end", () => resolve())
  })
  return { bytes, sha256: hash.digest("hex") }
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value))
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (!value || typeof value !== "object") return value
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, nested]) => [key, canonicalize(nested)]),
  )
}

function sha256Canonical(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex")
}

function deriveCodevalancheAccountsSchemaVersion(recordedMigrations: string[]): string {
  if (recordedMigrations.length === 0) return CODEVALANCHE_ACCOUNTS_EMPTY_SCHEMA_VERSION
  return [...recordedMigrations].sort((left, right) => left.localeCompare(right)).slice(-1)[0]!
}

export interface CodevalancheAccountsMigrationBackupResult {
  backupId: string
  directory: string
  dumpPath: string
  manifest: CodevalancheAccountsMigrationBackupManifest
}

/**
 * Captures a backup and publishes it by atomic directory rename. An interrupted
 * capture leaves only a `.pending-*` directory, which listing ignores, so a
 * half-written dump can never be selected for restore.
 */
export async function captureCodevalancheAccountsMigrationBackup(input: {
  backupRoot: string
  databaseLabel: string
  recordedMigrations: string[]
  estimatedDumpBytes: number
  /** Writes the dump to the given absolute path. Injected so the digest,
   *  manifest and publication logic are provable without a live cluster. */
  capture: (dumpPath: string) => Promise<void>
  freeBytes?: number | ((directory: string) => Promise<number>)
  now?: () => Date
}): Promise<CodevalancheAccountsMigrationBackupResult> {
  await planCodevalancheAccountsMigrationBackup({
    backupRoot: input.backupRoot,
    estimatedDumpBytes: input.estimatedDumpBytes,
    freeBytes: input.freeBytes,
  })

  await fs.mkdir(input.backupRoot, { recursive: true })
  const backupId = `${BACKUP_ID_PREFIX}${randomUUID().replace(/-/g, "")}`
  const pendingDirectory = path.join(input.backupRoot, `${PENDING_PREFIX}${backupId}`)
  await fs.mkdir(pendingDirectory, { recursive: false })
  const dumpPath = path.join(pendingDirectory, DUMP_FILE)

  try {
    try {
      await input.capture(dumpPath)
    } catch (error) {
      refuse("backup_capture_failed", (error as Error).message)
    }

    let digest: { bytes: number; sha256: string }
    try {
      digest = await sha256File(dumpPath)
    } catch (error) {
      refuse("backup_capture_failed", (error as Error).message)
    }
    if (digest.bytes === 0) refuse("backup_empty", "capture produced zero bytes")

    const createdAt = (input.now?.() ?? new Date()).toISOString()
    const recordedMigrations = [...input.recordedMigrations]
    const unsigned: Omit<CodevalancheAccountsMigrationBackupManifest, "manifestSha256"> = {
      format: BACKUP_MANIFEST_FORMAT,
      backupId,
      createdAt,
      databaseLabel: input.databaseLabel,
      schemaVersion: deriveCodevalancheAccountsSchemaVersion(recordedMigrations),
      recordedMigrations,
      dumpFile: DUMP_FILE,
      bytes: digest.bytes,
      sha256: digest.sha256,
    }
    const manifest: CodevalancheAccountsMigrationBackupManifest = {
      ...unsigned,
      manifestSha256: sha256Canonical(unsigned),
    }
    await createExclusiveFile(path.join(pendingDirectory, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`)

    const finalDirectory = path.join(input.backupRoot, backupId)
    await moveEntry(pendingDirectory, finalDirectory)
    return {
      backupId,
      directory: finalDirectory,
      dumpPath: path.join(finalDirectory, DUMP_FILE),
      manifest,
    }
  } catch (error) {
    await fs.rm(pendingDirectory, { force: true, recursive: true }).catch(() => undefined)
    throw error
  }
}

// ---------------------------------------------------------------------------
// Verify / list / restore
// ---------------------------------------------------------------------------

function parseCodevalancheAccountsMigrationBackupManifest(
  raw: string,
): CodevalancheAccountsMigrationBackupManifest | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  const candidate = parsed as Partial<CodevalancheAccountsMigrationBackupManifest>
  const rawFormat = (candidate as { format?: unknown }).format
  if (rawFormat !== BACKUP_MANIFEST_FORMAT && rawFormat !== LEGACY_BACKUP_MANIFEST_FORMAT) return null
  if (typeof candidate.backupId !== "string" || !BACKUP_ID_PATTERN.test(candidate.backupId)) return null
  if (typeof candidate.createdAt !== "string" || Number.isNaN(Date.parse(candidate.createdAt))) return null
  if (typeof candidate.databaseLabel !== "string") return null
  if (typeof candidate.schemaVersion !== "string" || candidate.schemaVersion.length === 0) return null
  if (!Array.isArray(candidate.recordedMigrations)) return null
  if (candidate.recordedMigrations.some((name) => typeof name !== "string")) return null
  if (candidate.dumpFile !== DUMP_FILE) return null
  if (!Number.isInteger(candidate.bytes) || (candidate.bytes as number) < 0) return null
  if (typeof candidate.sha256 !== "string" || !SHA256_PATTERN.test(candidate.sha256)) return null
  if (typeof candidate.manifestSha256 !== "string" || !SHA256_PATTERN.test(candidate.manifestSha256)) return null
  const { manifestSha256, ...unsigned } = candidate as CodevalancheAccountsMigrationBackupManifest
  // A hand-edited manifest cannot talk restore into accepting a different dump.
  if (manifestSha256 !== sha256Canonical(unsigned)) return null
  return {
    ...(candidate as CodevalancheAccountsMigrationBackupManifest),
    format: BACKUP_MANIFEST_FORMAT,
  }
}

/**
 * Re-reads and re-digests the dump. Any drift between the sealed manifest and
 * the bytes on disk is a refusal, never a warning.
 */
export async function verifyCodevalancheAccountsMigrationBackup(input: {
  backupRoot: string
  backupId: string
}): Promise<CodevalancheAccountsMigrationBackupManifest> {
  if (!BACKUP_ID_PATTERN.test(input.backupId)) {
    refuse("backup_id_invalid", input.backupId)
  }
  const directory = path.join(input.backupRoot, input.backupId)
  let rawManifest: string
  try {
    rawManifest = await fs.readFile(path.join(directory, MANIFEST_FILE), "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      refuse("backup_missing", input.backupId)
    }
    refuse("backup_manifest_invalid", (error as Error).message)
  }
  const manifest = parseCodevalancheAccountsMigrationBackupManifest(rawManifest)
  if (!manifest) refuse("backup_manifest_invalid", input.backupId)
  if (manifest.backupId !== input.backupId) {
    refuse("backup_manifest_invalid", `manifest names ${manifest.backupId}`)
  }
  let digest: { bytes: number; sha256: string }
  try {
    digest = await sha256File(path.join(directory, DUMP_FILE))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      refuse("backup_missing", `${input.backupId} has no dump`)
    }
    refuse("backup_digest_mismatch", (error as Error).message)
  }
  if (digest.bytes !== manifest.bytes || digest.sha256 !== manifest.sha256) {
    refuse(
      "backup_digest_mismatch",
      `${input.backupId} expected ${manifest.sha256}/${manifest.bytes}, found ${digest.sha256}/${digest.bytes}`,
    )
  }
  return manifest
}

/** Published backups only, oldest first. `.pending-*` captures are invisible. */
export async function listCodevalancheAccountsMigrationBackups(
  backupRoot: string,
): Promise<CodevalancheAccountsMigrationBackupManifest[]> {
  let names: string[]
  try {
    names = await fs.readdir(backupRoot)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    refuse("backup_root_unusable", (error as Error).message)
  }
  const manifests: CodevalancheAccountsMigrationBackupManifest[] = []
  for (const name of names.filter((entry) => BACKUP_ID_PATTERN.test(entry))) {
    let raw: string
    try {
      raw = await fs.readFile(path.join(backupRoot, name, MANIFEST_FILE), "utf8")
    } catch {
      continue
    }
    const manifest = parseCodevalancheAccountsMigrationBackupManifest(raw)
    if (manifest && manifest.backupId === name) manifests.push(manifest)
  }
  return manifests.sort((left, right) => {
    const byTime = Date.parse(left.createdAt) - Date.parse(right.createdAt)
    if (byTime !== 0) return byTime
    return left.backupId < right.backupId ? -1 : left.backupId > right.backupId ? 1 : 0
  })
}

export interface CodevalancheAccountsMigrationRestoreResult {
  backupId: string
  destinationPath: string
  bytes: number
  sha256: string
  manifest: CodevalancheAccountsMigrationBackupManifest
}

/**
 * Materialises the backup at a FRESH destination and re-digests what was
 * actually written. Verification happens before the first byte leaves the
 * backup, so a corrupted backup refuses instead of restoring garbage.
 */
export async function restoreCodevalancheAccountsMigrationBackup(input: {
  backupRoot: string
  backupId: string
  destinationPath: string
}): Promise<CodevalancheAccountsMigrationRestoreResult> {
  const manifest = await verifyCodevalancheAccountsMigrationBackup(input)
  const destination = path.resolve(input.destinationPath)
  try {
    await fs.stat(destination)
    refuse("restore_destination_occupied", destination)
  } catch (error) {
    if (error instanceof CodevalancheAccountsMigrationBackupRefusal) throw error
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      refuse("restore_destination_occupied", (error as Error).message)
    }
  }
  await fs.mkdir(path.dirname(destination), { recursive: true })
  await copyFileStreamingDurable(path.join(input.backupRoot, input.backupId, DUMP_FILE), destination)
  const written = await sha256File(destination)
  if (written.bytes !== manifest.bytes || written.sha256 !== manifest.sha256) {
    await fs.rm(destination, { force: true })
    refuse("restore_write_mismatch", `${input.backupId} -> ${destination}`)
  }
  return {
    backupId: input.backupId,
    destinationPath: destination,
    bytes: written.bytes,
    sha256: written.sha256,
    manifest,
  }
}

// ---------------------------------------------------------------------------
// Crashed-capture sweep
// ---------------------------------------------------------------------------

/**
 * How long a `.pending-*` capture directory must have been untouched before it
 * is treated as abandoned. A capture in flight writes to its dump continuously,
 * so this window is what separates "another migrator is working" from "a
 * process died here".
 */
export const CODEVALANCHE_ACCOUNTS_PENDING_SWEEP_MIN_AGE_MS = 60 * 60 * 1000

/**
 * Names a directory left behind by an interrupted capture. Deliberately
 * NARROWER than the `.pending-` prefix: writeFileAtomic stages the migration
 * intent as `.pending-<uuid>.json` in the same root, and a sweep that matched
 * the bare prefix would race a concurrent intent write and delete the ledger
 * out from under it.
 */
const PENDING_CAPTURE_PATTERN = /^\.pending-cambk_[a-f0-9]{32}$/

export interface CodevalancheAccountsPendingSweepResult {
  swept: string[]
  retained: string[]
}

/**
 * Removes abandoned `.pending-*` capture directories.
 *
 * These are invisible to listing by design — a half-written dump must never be
 * selectable for restore — but invisible is not the same as gone: every crashed
 * or killed capture leaves one behind, holding a full database dump's worth of
 * disk, and nothing ever removed them. On a machine where migrations fail
 * repeatedly they accumulate until the space preflight starts refusing.
 *
 * Never creates the backup root, so a run that skips the backup entirely still
 * leaves nothing on disk.
 */
export async function sweepCodevalancheAccountsMigrationBackupPending(input: {
  backupRoot: string
  minAgeMs?: number
  now?: () => Date
}): Promise<CodevalancheAccountsPendingSweepResult> {
  const minAgeMs = input.minAgeMs ?? CODEVALANCHE_ACCOUNTS_PENDING_SWEEP_MIN_AGE_MS
  if (!Number.isFinite(minAgeMs) || minAgeMs < 0) {
    refuse("backup_root_unusable", `minAgeMs must be a non-negative number, got ${String(minAgeMs)}`)
  }
  // Annotated as string[] explicitly: ReturnType over readdir's overloads
  // resolves differently under the app and typecheck tsconfigs, and the names
  // are consumed as strings below.
  let entries: string[]
  try {
    entries = await fs.readdir(input.backupRoot)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { swept: [], retained: [] }
    refuse("backup_root_unusable", (error as Error).message)
  }
  const cutoff = (input.now?.() ?? new Date()).getTime() - minAgeMs
  const swept: string[] = []
  const retained: string[] = []
  for (const name of entries) {
    if (!PENDING_CAPTURE_PATTERN.test(name)) continue
    const candidate = path.join(input.backupRoot, name)
    let stats: Awaited<ReturnType<typeof fs.stat>>
    try {
      stats = await fs.stat(candidate)
    } catch {
      continue
    }
    // Only directories: a `.pending-*.json` staging file is never a capture.
    if (!stats.isDirectory()) continue
    if (stats.mtimeMs > cutoff) {
      retained.push(name)
      continue
    }
    try {
      await fs.rm(candidate, { recursive: true, force: true })
      swept.push(name)
    } catch {
      retained.push(name)
    }
  }
  return { swept: swept.sort(), retained: retained.sort() }
}

// ---------------------------------------------------------------------------
// Emptiness — proven against the database, never inferred from the ledger
// ---------------------------------------------------------------------------

/**
 * Counts the relations a user would mourn. System schemas are excluded by
 * prefix because PostgreSQL reserves `pg_`, which also removes pg_toast and
 * every per-backend pg_temp_N schema.
 */
export const CODEVALANCHE_ACCOUNTS_EMPTINESS_PROBE_SQL = `
SELECT count(*)::bigint AS user_relations
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p', 'm', 'f', 'v', 'S')
  AND n.nspname <> 'information_schema'
  AND left(n.nspname, 3) <> 'pg_'
`.trim()

export interface CodevalancheAccountsEmptinessProbe {
  empty: boolean
  userRelations: number
}

/**
 * `count(*)::bigint` arrives from node-postgres as a STRING, because a bigint
 * does not survive a double. Anything else is an answer this code does not
 * understand, and an answer it does not understand is not evidence of
 * emptiness.
 */
export function interpretCodevalancheAccountsEmptinessProbeRows(
  rows: Array<Record<string, unknown>>,
): CodevalancheAccountsEmptinessProbe {
  if (!Array.isArray(rows) || rows.length !== 1) {
    refuse("emptiness_probe_unusable", `expected exactly one row, got ${String(rows?.length)}`)
  }
  const raw = rows[0]?.user_relations
  let count: number | null = null
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) count = raw
  else if (typeof raw === "bigint" && raw >= BigInt(0)) count = Number(raw)
  else if (typeof raw === "string" && /^\d+$/.test(raw)) count = Number.parseInt(raw, 10)
  if (count === null) {
    refuse("emptiness_probe_unusable", `user_relations is not a count: ${String(raw)}`)
  }
  return { empty: count === 0, userRelations: count }
}

/**
 * Asks the database whether it holds anything.
 *
 * FAIL-CLOSED: any failure to obtain a usable answer reports NOT empty. The
 * only consequence of a wrong "not empty" is an unnecessary backup; the
 * consequence of a wrong "empty" is a migration that runs over live data with
 * no backup at all, which is the failure this whole surface exists to prevent.
 */
export async function probeCodevalancheAccountsDatabaseEmptiness(input: {
  client: AccountsSqlClient
}): Promise<CodevalancheAccountsEmptinessProbe> {
  try {
    const result = await input.client.query(CODEVALANCHE_ACCOUNTS_EMPTINESS_PROBE_SQL)
    return interpretCodevalancheAccountsEmptinessProbeRows(result.rows)
  } catch {
    return { empty: false, userRelations: Number.NaN }
  }
}

// ---------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------

export interface CodevalancheAccountsBackupPruneResult {
  kept: string[]
  pruned: string[]
}

/**
 * Retention. `keep` must be at least 1, and the newest backup is never a
 * candidate: a prune that could leave zero restorable copies is the failure
 * this whole surface exists to prevent, so it refuses instead.
 */
export async function pruneCodevalancheAccountsMigrationBackups(input: {
  backupRoot: string
  keep: number
}): Promise<CodevalancheAccountsBackupPruneResult> {
  if (!Number.isInteger(input.keep) || input.keep < 1) {
    refuse("retention_keep_invalid", `keep must be an integer >= 1, got ${String(input.keep)}`)
  }
  const manifests = await listCodevalancheAccountsMigrationBackups(input.backupRoot)
  if (manifests.length <= 1) {
    return { kept: manifests.map((manifest) => manifest.backupId), pruned: [] }
  }
  const keepCount = Math.max(1, Math.min(input.keep, manifests.length))
  const keptManifests = manifests.slice(manifests.length - keepCount)
  const prunedManifests = manifests.slice(0, manifests.length - keepCount)
  const newest = manifests[manifests.length - 1]!
  if (prunedManifests.some((manifest) => manifest.backupId === newest.backupId)) {
    refuse("retention_would_remove_only_copy", newest.backupId)
  }
  if (keptManifests.length === 0) {
    refuse("retention_would_remove_only_copy", "retention would leave no backup")
  }
  // Counting copies is not the same as having one. If every backup retention
  // would keep is unrestorable, deleting the older ones destroys the last good
  // copy while the count still looks healthy.
  let survivorVerified = false
  for (const manifest of keptManifests) {
    try {
      await verifyCodevalancheAccountsMigrationBackup({
        backupRoot: input.backupRoot,
        backupId: manifest.backupId,
      })
      survivorVerified = true
      break
    } catch (error) {
      if (!(error instanceof CodevalancheAccountsMigrationBackupRefusal)) throw error
    }
  }
  if (!survivorVerified) {
    refuse(
      "retention_would_remove_only_copy",
      "no backup that retention would keep verifies; refusing to delete the older ones",
    )
  }
  for (const manifest of prunedManifests) {
    await fs.rm(path.join(input.backupRoot, manifest.backupId), { force: true, recursive: true })
  }
  return {
    kept: keptManifests.map((manifest) => manifest.backupId),
    pruned: prunedManifests.map((manifest) => manifest.backupId),
  }
}

// ---------------------------------------------------------------------------
// Resumable migration intent
// ---------------------------------------------------------------------------

export function getCodevalancheAccountsMigrationIntentPath(backupRoot: string): string {
  return path.join(backupRoot, INTENT_FILE)
}

function parseCodevalancheAccountsMigrationIntent(
  raw: string,
): CodevalancheAccountsMigrationIntent | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  const candidate = parsed as Partial<CodevalancheAccountsMigrationIntent>
  const rawFormat = (candidate as { format?: unknown }).format
  if (rawFormat !== INTENT_FORMAT && rawFormat !== LEGACY_INTENT_FORMAT) return null
  if (candidate.status !== "in-flight" && candidate.status !== "applied") return null
  if (typeof candidate.backupId !== "string" || !BACKUP_ID_PATTERN.test(candidate.backupId)) return null
  if (typeof candidate.backupSha256 !== "string" || !SHA256_PATTERN.test(candidate.backupSha256)) return null
  if (typeof candidate.fromSchemaVersion !== "string" || candidate.fromSchemaVersion.length === 0) return null
  if (!Array.isArray(candidate.pending) || candidate.pending.some((name) => typeof name !== "string")) return null
  if (!Array.isArray(candidate.applied) || candidate.applied.some((name) => typeof name !== "string")) return null
  if (typeof candidate.createdAt !== "string" || Number.isNaN(Date.parse(candidate.createdAt))) return null
  // Applied must be a prefix of pending, or the ledger describes a run that the
  // planned sequence cannot explain.
  if (candidate.applied.length > candidate.pending.length) return null
  if (candidate.applied.some((name, index) => name !== candidate.pending![index])) return null
  return {
    ...(candidate as CodevalancheAccountsMigrationIntent),
    format: INTENT_FORMAT,
  }
}

export async function writeCodevalancheAccountsMigrationIntent(input: {
  backupRoot: string
  intent: CodevalancheAccountsMigrationIntent
}): Promise<void> {
  const source = `${JSON.stringify(input.intent, null, 2)}\n`
  if (!parseCodevalancheAccountsMigrationIntent(source)) {
    refuse("migration_intent_corrupt", "refusing to write an intent that cannot be read back")
  }
  await writeFileAtomicDurable(getCodevalancheAccountsMigrationIntentPath(input.backupRoot), source)
}

export async function readCodevalancheAccountsMigrationIntent(
  backupRoot: string,
): Promise<CodevalancheAccountsMigrationIntentReadResult> {
  let source: string
  try {
    source = await fs.readFile(getCodevalancheAccountsMigrationIntentPath(backupRoot), "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "absent" }
    throw error
  }
  const intent = parseCodevalancheAccountsMigrationIntent(source)
  // Fail-closed: an unreadable ledger is an unfinished migration, not "none".
  return intent ? { status: "present", intent } : { status: "corrupt" }
}

export async function clearCodevalancheAccountsMigrationIntent(backupRoot: string): Promise<void> {
  await fs.rm(getCodevalancheAccountsMigrationIntentPath(backupRoot), { force: true })
}

/**
 * Records one committed migration. Called after the runner observes COMMIT, so
 * an interruption at any point leaves the ledger naming exactly what landed.
 */
export async function recordCodevalancheAccountsMigrationApplied(input: {
  backupRoot: string
  name: string
}): Promise<CodevalancheAccountsMigrationIntent> {
  const read = await readCodevalancheAccountsMigrationIntent(input.backupRoot)
  if (read.status === "absent") {
    refuse("migration_intent_corrupt", "no migration intent to record progress against")
  }
  if (read.status === "corrupt") refuse("migration_intent_corrupt", input.backupRoot)
  const next: CodevalancheAccountsMigrationIntent = {
    ...read.intent,
    applied: [...read.intent.applied, input.name],
  }
  if (next.applied.length > next.pending.length
    || next.pending[next.applied.length - 1] !== input.name) {
    refuse(
      "migration_intent_diverged",
      `${input.name} is not the next pending migration`,
    )
  }
  next.status = next.applied.length === next.pending.length ? "applied" : "in-flight"
  await writeCodevalancheAccountsMigrationIntent({ backupRoot: input.backupRoot, intent: next })
  return next
}

export interface CodevalancheAccountsMigrationResumePlan {
  /** Migrations still to apply, in order. */
  remaining: string[]
  /** True when the recorded intent is already fully applied. */
  complete: boolean
}

/**
 * What a resumed run must still do. Refuses when the ledger and the migrations
 * on disk disagree — a resume that guesses is a resume that loses data.
 */
export function resolveCodevalancheAccountsMigrationResumePlan(input: {
  intent: CodevalancheAccountsMigrationIntent
  migrationNames: string[]
}): CodevalancheAccountsMigrationResumePlan {
  const { intent } = input
  const planned = [...input.migrationNames].sort((left, right) => left.localeCompare(right))
  if (intent.pending.some((name, index) => planned[index] !== name)) {
    refuse(
      "migration_intent_diverged",
      "recorded pending sequence is not a prefix of the migrations on disk",
    )
  }
  const remaining = planned.slice(intent.applied.length)
  return { remaining, complete: remaining.length === 0 }
}

// ---------------------------------------------------------------------------
// The composed migration: backup -> verify -> intent -> apply -> clear -> prune
// ---------------------------------------------------------------------------

type CodevalancheAccountsBackupSkipReason =
  | "fresh_database_nothing_to_lose"
  | "no_pending_migrations"

export interface CodevalancheAccountsGuardedMigrationResult {
  applied: string[]
  skipped: string[]
  backupId: string | null
  backupSkippedReason: CodevalancheAccountsBackupSkipReason | null
  retainedBackups: string[]
  resumedFrom: string[] | null
  /**
   * The evidence behind a `fresh_database_nothing_to_lose` skip, or null when
   * the skip was never claimed. A skip without a probe is not representable.
   */
  emptinessProbe: CodevalancheAccountsEmptinessProbe | null
  /** Abandoned `.pending-*` capture directories removed by this run. */
  sweptPendingCaptures: string[]
}

/**
 * The order this function enforces is the whole point of the surface, so it
 * lives here as a testable composition rather than as prose in the CLI script:
 * no migration SQL may be issued until a backup exists, has been read back and
 * re-digested, and an intent naming it has been durably written.
 *
 * `recordedMigrations` is `null` when the database has no schema_migrations
 * relation at all. Such a database holds nothing to lose, and a partial run on
 * it is already resumable because the runner skips recorded migrations.
 */
export async function migrateCodevalancheAccountsWithBackup(input: {
  backupRoot: string
  client: AccountsSqlClient
  migrations: CodevalancheAccountsMigration[]
  recordedMigrations: string[] | null
  databaseLabel: string
  estimatedDumpBytes: number
  capture: (dumpPath: string) => Promise<void>
  keep: number
  freeBytes?: number | ((directory: string) => Promise<number>)
  now?: () => Date
  pendingSweepMinAgeMs?: number
}): Promise<CodevalancheAccountsGuardedMigrationResult> {
  const migrationNames = input.migrations.map((migration) => migration.name)

  const existing = await readCodevalancheAccountsMigrationIntent(input.backupRoot)
  if (existing.status === "corrupt") {
    refuse(
      "migration_intent_corrupt",
      `${input.backupRoot} holds an unreadable migration intent; resolve it before migrating`,
    )
  }
  let resumedFrom: string[] | null = null
  if (existing.status === "present" && existing.intent.status === "in-flight") {
    // A resumed run must know its safety net is still intact before it touches
    // the schema again.
    await verifyCodevalancheAccountsMigrationBackup({
      backupRoot: input.backupRoot,
      backupId: existing.intent.backupId,
    })
    resumedFrom = resolveCodevalancheAccountsMigrationResumePlan({
      intent: existing.intent,
      migrationNames,
    }).remaining
  }

  const recorded = input.recordedMigrations
  const unrecorded = migrationNames.filter((name) => !(recorded ?? []).includes(name))

  // Leftovers from captures that were killed mid-write. Swept before this run
  // stages its own, so they cannot accumulate across failed migrations.
  const sweep = await sweepCodevalancheAccountsMigrationBackupPending({
    backupRoot: input.backupRoot,
    minAgeMs: input.pendingSweepMinAgeMs,
    now: input.now,
  })

  // The ledger is not evidence about the database. An empty (or absent)
  // schema_migrations is exactly what a truncated ledger, a data-only restore
  // or a botched manual repair also looks like, and treating it as "fresh"
  // hands an attacker a one-row DELETE that disarms every backup. So when the
  // ledger claims there is nothing to lose, the DATABASE has to agree.
  let emptinessProbe: CodevalancheAccountsEmptinessProbe | null = null
  let needsBackup = false
  if (unrecorded.length > 0) {
    if (recorded !== null && recorded.length > 0) {
      needsBackup = true
    } else {
      emptinessProbe = await probeCodevalancheAccountsDatabaseEmptiness({ client: input.client })
      needsBackup = !emptinessProbe.empty
    }
  }

  // The ledger records the FULL target sequence with the already-recorded
  // migrations as its applied prefix, not just the work this run expects to do.
  // `recordedMigrations` is read before the runner takes its advisory lock, so
  // it can be stale in either direction; anchoring the ledger to the whole
  // sequence means a stale read still lines up positionally instead of dying
  // half-way through with a divergence the operator cannot act on.
  const sortedNames = [...migrationNames].sort((left, right) => left.localeCompare(right))
  const appliedPrefix: string[] = []
  for (const name of sortedNames) {
    if (!(recorded ?? []).includes(name)) break
    appliedPrefix.push(name)
  }
  if (recorded !== null && recorded.length !== appliedPrefix.length) {
    refuse(
      "migration_intent_diverged",
      "the recorded migrations are not a prefix of the migrations on disk",
    )
  }

  let backupId: string | null = null
  if (needsBackup) {
    const captured = await captureCodevalancheAccountsMigrationBackup({
      backupRoot: input.backupRoot,
      databaseLabel: input.databaseLabel,
      // `null` means "no schema_migrations relation". A database in that state
      // can still hold data (a dropped ledger, a data-only restore), and it is
      // now backed up, so the manifest records an empty recorded set rather
      // than crashing on a null.
      recordedMigrations: recorded ?? [],
      estimatedDumpBytes: input.estimatedDumpBytes,
      capture: input.capture,
      freeBytes: input.freeBytes,
      now: input.now,
    })
    // A backup nobody has read back is not a backup.
    const manifest = await verifyCodevalancheAccountsMigrationBackup({
      backupRoot: input.backupRoot,
      backupId: captured.backupId,
    })
    backupId = captured.backupId
    await writeCodevalancheAccountsMigrationIntent({
      backupRoot: input.backupRoot,
      intent: {
        format: INTENT_FORMAT,
        status: "in-flight",
        backupId,
        backupSha256: manifest.sha256,
        fromSchemaVersion: deriveCodevalancheAccountsSchemaVersion(recorded ?? []),
        pending: sortedNames,
        applied: appliedPrefix,
        createdAt: (input.now?.() ?? new Date()).toISOString(),
      },
    })
  }

  const backupRoot = input.backupRoot
  const result = await runCodevalancheAccountsMigrations({
    client: input.client,
    migrations: input.migrations,
    onMigrationApplied: backupId
      ? async (name) => {
        await recordCodevalancheAccountsMigrationApplied({ backupRoot, name })
      }
      : undefined,
  })

  if (backupId) {
    await clearCodevalancheAccountsMigrationIntent(backupRoot)
    await pruneCodevalancheAccountsMigrationBackups({ backupRoot, keep: input.keep })
  }
  return {
    applied: result.applied,
    skipped: result.skipped,
    backupId,
    // The fresh-database claim is only made when a probe actually observed an
    // empty database; every other skip is "there was no work to do".
    backupSkippedReason: backupId
      ? null
      : emptinessProbe?.empty === true
        ? "fresh_database_nothing_to_lose"
        : "no_pending_migrations",
    retainedBackups: backupId
      ? (await listCodevalancheAccountsMigrationBackups(backupRoot)).map((entry) => entry.backupId)
      : [],
    resumedFrom,
    emptinessProbe,
    sweptPendingCaptures: sweep.swept,
  }
}
