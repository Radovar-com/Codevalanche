import { getEnvironment } from '../../config/environment.ts'
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"

import type { ZodType } from "zod"
import { isAbortError, throwIfAborted } from "../../ai/abort.ts"
import {
  acquireWorkspaceShareLease,
  type BorrowedGuard,
  withShareLease,
} from "../../desktop/shareLeaseScope.ts"
import { withRecoverableFileLock } from "./recoverableFileLock.ts"
import { writeJsonFileAtomic } from "./workspaceAtomicWrite.ts"
import { resolveCodevalancheWorkspaceInternalMetadataPath } from "./workspaceInternalMetadataPath.ts"
import { withCodevalancheWorkspaceMutationLock } from "./workspaceMutationMutex.ts"
import {
  AGENT_TOOL_HISTORY_SHARE_LEASE_POLICY,
  buildWorkspaceShareLeasePaths,
} from "./workspaceShareLeaseProtocol.ts"

const AGENT_TOOL_HISTORY_SHARE_LEASE_SOURCE_ENV =
  "CODEVALANCHE_AGENT_TOOL_HISTORY_SHARE_LEASE_SOURCE"

type ShareLeaseFactory = (input: {
  anchorPath: string
  protocolPath: string
  targetPath: string
}) => BorrowedGuard

let testShareLeaseFactory: ShareLeaseFactory | null = null

export async function withBoundedJsonLedgerShareLeaseFactoryForTest<T>(
  factory: ShareLeaseFactory,
  run: () => Promise<T>,
): Promise<T> {
  if (getEnvironment().NODE_ENV !== "test") throw new Error("workspace_share_lease_test_factory_refused")
  if (testShareLeaseFactory) throw new Error("workspace_share_lease_test_factory_nested")
  testShareLeaseFactory = factory
  try {
    return await run()
  } finally {
    testShareLeaseFactory = null
  }
}

type BoundedJsonLedgerInput = {
  workspaceRoot: string
  workspaceId?: string
  signal?: AbortSignal
}

export type BoundedJsonLedger<T, TDocument = T[]> = {
  read(input: BoundedJsonLedgerInput): Promise<T[]>
  readDocument(input: BoundedJsonLedgerInput): Promise<TDocument>
  /**
   * `readDocument`, plus a version naming exactly the bytes that document was
   * parsed from: `sha256:<digest of the source>`, or `absent`/`empty` when there
   * was no source. Two reads with the same version returned equal documents, so
   * a reader may key work derived from the document on it.
   */
  readDocumentVersioned(input: BoundedJsonLedgerInput): Promise<{ document: TDocument; version: string }>
  append(input: BoundedJsonLedgerInput & { entry: T }): Promise<void>
  replaceAll(input: BoundedJsonLedgerInput & { entries: T[] }): Promise<void>
  update(input: BoundedJsonLedgerInput & {
    updater(entries: T[], document: TDocument): T[] | Promise<T[]>
  }): Promise<TDocument>
  /**
   * Document-level locked read-modify-write for ledgers whose truth includes
   * document fields beyond the entry list (generation, sequence, receipts).
   * Runs under the exact same mutation + file lock discipline as update();
   * the returned document is schema-validated before the atomic write.
   */
  updateDocument(input: BoundedJsonLedgerInput & {
    updater(document: TDocument): TDocument | Promise<TDocument>
    assertBeforeCommit?: () => void
  }): Promise<TDocument>
  /**
   * Runs a read-only document transaction under the ledger's exact mutation
   * and cross-process file locks. Callers use this when an adjacent artifact
   * must stay bound to the freshly parsed document until their own durable
   * protocol completes, without rewriting the ledger merely to hold its lock.
   */
  withLockedDocument<TResult>(input: BoundedJsonLedgerInput & {
    reader(document: TDocument): TResult | Promise<TResult>
  }): Promise<TResult>
  /**
   * Internal helper: returns the full ledger file path given a workspace root.
   * Exposed for focused persistence tests.
   */
  resolvePath(workspaceRoot: string): string
}

type BoundedJsonLedgerDocumentConfig<T, TDocument> = {
  schema: ZodType<TDocument>
  getEntries(document: TDocument): T[]
  build(input: {
    workspaceId?: string
    entries: T[]
    previousDocument: TDocument | null
    now: string
  }): TDocument
}

export type BoundedJsonLedgerConfig<T, TDocument = T[]> = {
  /** Integrity-sensitive ledgers may distinguish a missing file from an existing blank file. */
  rejectExistingBlankSource?: boolean
  /**
   * Relative path within the workspace root, usually under .creator.
   */
  relativePath: string
  /**
   * Zod schema for a single ledger entry.
   */
  entrySchema: ZodType<T>
  /**
   * Maximum number of entries retained.
   */
  max: number
  /**
   * Optional sort: entries are sorted descending before the max cap is applied.
   */
  sortKey?: (entry: T) => string | number
  /**
   * Optional dedup: an appended or replacement entry replaces any existing entry with the same key.
   */
  dedupKey?: (entry: T) => string
  /**
   * Optional retention policy for ledgers whose active records must not be
   * silently evicted. Receives deduplicated (and, when configured, sorted)
   * entries and must either return at most `max` entries or fail explicitly.
   */
  retainEntries?: (entries: T[], max: number) => T[]
  /**
   * Optional document envelope for legacy files shaped like
   * { workspaceId, entries } or { version, workspaceId, attachments }.
   */
  document?: BoundedJsonLedgerDocumentConfig<T, TDocument>
  /** Source-only native custody. Only the named complete resource family may opt in. */
  publicationPolicy?: typeof AGENT_TOOL_HISTORY_SHARE_LEASE_POLICY
}

// Read-path cache size per ledger instance. Keyed by absolute file path, so in
// practice this is bounded by (distinct workspace roots seen); the cap only
// guards a long-lived sidecar that opens many workspaces over its lifetime.
const LEDGER_READ_CACHE_MAX_ENTRIES = 64
const LEDGER_FILE_LOCK_TIMEOUT_MS = 30_000
const LEDGER_FILE_LOCK_STALE_MS = 30_000
const LEDGER_FILE_LOCK_RETRY_MS = 20

export function createBoundedJsonLedger<T, TDocument = T[]>(
  config: BoundedJsonLedgerConfig<T, TDocument>,
): BoundedJsonLedger<T, TDocument> {
  if (config.max < 1 || !Number.isInteger(config.max)) {
    throw new Error("Bounded JSON ledger max must be a positive integer.")
  }

  // Hot-path parse cache. Every /studio navigation re-reads these ledgers
  // (agent-loops history alone is ~1.4MB and is JSON-parsed AND Zod-validated
  // twice per read), even when only the conversation changed. Filesystem
  // timestamps are not a safe cache key on Windows: a same-size rewrite can
  // retain mtime and ctime. Hash the bytes we must trust, then reuse only the
  // parsed/validated document.
  // The mutation path (update -> writeEntries) intentionally reads fresh below,
  // so the cache never feeds a read-modify-write.
  const readCache = new Map<string, { sourceSha256: string; document: TDocument }>()

  function resolvePath(workspaceRoot: string) {
    return resolveCodevalancheWorkspaceInternalMetadataPath(
      workspaceRoot,
      normalizeRelativePath(config.relativePath),
    )
  }

  function assertSourceNotBlank(source: string | null) {
    if (source !== null && source.trim() === "" && config.rejectExistingBlankSource) {
      throw new Error("Workspace ledger document must not be blank.")
    }
  }

  async function readDocumentFromDisk(input: BoundedJsonLedgerInput): Promise<TDocument> {
    const filePath = resolvePath(input.workspaceRoot)
    const source = await readLedgerSource(filePath)
    assertSourceNotBlank(source)
    if (source === null || source.trim() === "") {
      return buildDocument({
        workspaceId: input.workspaceId,
        entries: [],
        previousDocument: null,
      })
    }

    const raw = JSON.parse(source) as unknown
    return parseDocument(raw)
  }

  async function readDocument(input: BoundedJsonLedgerInput): Promise<TDocument> {
    return (await readDocumentVersioned(input)).document
  }

  async function readDocumentVersioned(input: BoundedJsonLedgerInput): Promise<{ document: TDocument; version: string }> {
    const filePath = resolvePath(input.workspaceRoot)
    const source = await readLedgerSource(filePath)
    assertSourceNotBlank(source)
    if (source === null || source.trim() === "") {
      readCache.delete(filePath)
      return {
        document: buildDocument({
          workspaceId: input.workspaceId,
          entries: [],
          previousDocument: null,
        }),
        version: source === null ? "absent" : "empty",
      }
    }

    const sourceSha256 = createHash("sha256").update(source).digest("hex")
    const version = `sha256:${sourceSha256}`
    const cached = readCache.get(filePath)
    if (cached && cached.sourceSha256 === sourceSha256) {
      return { document: cloneLedgerValue(cached.document), version }
    }

    const document = parseDocument(JSON.parse(source) as unknown)
    if (readCache.size >= LEDGER_READ_CACHE_MAX_ENTRIES) {
      const oldestKey = readCache.keys().next().value
      if (oldestKey !== undefined) readCache.delete(oldestKey)
    }
    // The cache owns an isolated, frozen snapshot. Callers always receive a
    // detached clone, so mutating a read result cannot poison later cache hits.
    const cachedDocument = deepFreezeLedgerValue(cloneLedgerValue(document))
    readCache.set(filePath, { sourceSha256, document: cachedDocument })
    return { document: cloneLedgerValue(cachedDocument), version }
  }

  async function read(input: BoundedJsonLedgerInput): Promise<T[]> {
    const document = await readDocument(input)
    return getDocumentEntries(document)
  }

  async function append(input: BoundedJsonLedgerInput & { entry: T }): Promise<void> {
    const parsedEntry = config.entrySchema.parse(input.entry)
    await update({
      ...input,
      updater: (existing) => applyDedup([...existing, parsedEntry]),
    })
  }

  async function replaceAll(input: BoundedJsonLedgerInput & { entries: T[] }): Promise<void> {
    await update({
      ...input,
      updater: () => input.entries.map((entry) => config.entrySchema.parse(entry)),
    })
  }

  async function update(input: BoundedJsonLedgerInput & {
    updater(entries: T[], document: TDocument): T[] | Promise<T[]>
  }): Promise<TDocument> {
    let expectedDocument: TDocument | null = null
    return withCodevalancheWorkspaceMutationLock(buildLedgerLockKey(input, config.relativePath), async () => {
      const filePath = resolvePath(input.workspaceRoot)
      return withLedgerMutationAuthority(input, filePath, async () => {
        throwIfAborted(input.signal)
        // Read fresh under the lock; never trust the read cache for a
        // read-modify-write, or a concurrent append could be lost.
        const previousDocument = await readDocumentFromDisk(input)
        const existing = getDocumentEntries(previousDocument)
        const nextEntries = await input.updater([...existing], previousDocument)
        throwIfAborted(input.signal)
        return writeEntries({
          input,
          entries: nextEntries.map((entry) => config.entrySchema.parse(entry)),
          previousDocument,
          captureExpected: (document) => {
            expectedDocument = document
          },
        })
      }, (error) => reconcileExpectedDocumentAfterMutationError(input, expectedDocument, error))
    }, input.signal)
  }

  async function writeEntries(input: {
    input: BoundedJsonLedgerInput
    entries: T[]
    previousDocument: TDocument | null
    captureExpected?: (document: TDocument) => void
  }): Promise<TDocument> {
    const entries = applyRetention(input.entries)
    const document = buildDocument({
      workspaceId: input.input.workspaceId,
      entries,
      previousDocument: input.previousDocument,
    })
    input.captureExpected?.(document)
    const filePath = resolvePath(input.input.workspaceRoot)
    await writeJsonFileAtomic(filePath, document)
    readCache.delete(filePath)
    return document
  }

  function parseDocument(raw: unknown): TDocument {
    if (config.document) {
      const document = config.document.schema.parse(raw)
      config.document.getEntries(document).forEach((entry) => config.entrySchema.parse(entry))
      return document
    }
    const entries = Array.isArray(raw) ? raw : []
    return entries.map((entry) => config.entrySchema.parse(entry)) as TDocument
  }

  function getDocumentEntries(document: TDocument): T[] {
    if (config.document) {
      return config.document.getEntries(document)
    }
    return document as T[]
  }

  function buildDocument(input: {
    workspaceId?: string
    entries: T[]
    previousDocument: TDocument | null
  }): TDocument {
    if (config.document) {
      return config.document.build({
        workspaceId: input.workspaceId,
        entries: applyRetention(input.entries),
        previousDocument: input.previousDocument,
        now: new Date().toISOString(),
      })
    }
    return applyRetention(input.entries) as TDocument
  }

  function applyRetention(entries: T[]) {
    const ordered = applyDedup(entries)
    if (config.sortKey) {
      ordered.sort((left, right) => compareSortKeys(config.sortKey!(right), config.sortKey!(left)))
    }
    if (config.retainEntries) {
      const retained = config.retainEntries([...ordered], config.max)
      if (retained.length > config.max) {
        throw new Error("Bounded JSON ledger retention policy exceeded max entries.")
      }
      return retained
    }
    return config.sortKey ? ordered.slice(0, config.max) : ordered.slice(-config.max)
  }

  function applyDedup(entries: T[]) {
    if (!config.dedupKey) {
      return [...entries]
    }
    const order: string[] = []
    const byKey = new Map<string, T>()
    for (const entry of entries) {
      const key = config.dedupKey(entry)
      const existingIndex = order.indexOf(key)
      if (existingIndex >= 0) {
        order.splice(existingIndex, 1)
      }
      order.push(key)
      byKey.set(key, entry)
    }
    return order.map((key) => byKey.get(key) as T)
  }

  async function updateDocument(input: BoundedJsonLedgerInput & {
    updater(document: TDocument): TDocument | Promise<TDocument>
    assertBeforeCommit?: () => void
  }): Promise<TDocument> {
    let expectedDocument: TDocument | null = null
    return withCodevalancheWorkspaceMutationLock(buildLedgerLockKey(input, config.relativePath), async () => {
      const filePath = resolvePath(input.workspaceRoot)
      return withLedgerMutationAuthority(input, filePath, async () => {
        throwIfAborted(input.signal)
        // Read fresh under the lock; a corrupt or unparseable document throws
        // here and the write never happens (fail-closed, no silent reset).
        const previousDocument = await readDocumentFromDisk(input)
        const nextDocument = await input.updater(previousDocument)
        throwIfAborted(input.signal)
        const validated = parseDocument(nextDocument)
        expectedDocument = validated
        await writeJsonFileAtomic(filePath, validated, input.assertBeforeCommit ? { assertBeforePublish: input.assertBeforeCommit } : {})
        readCache.delete(filePath)
        return validated
      }, (error) => reconcileExpectedDocumentAfterMutationError(input, expectedDocument, error))
    }, input.signal)
  }

  async function withLockedDocument<TResult>(input: BoundedJsonLedgerInput & {
    reader(document: TDocument): TResult | Promise<TResult>
  }): Promise<TResult> {
    return withCodevalancheWorkspaceMutationLock(buildLedgerLockKey(input, config.relativePath), async () => {
      const filePath = resolvePath(input.workspaceRoot)
      if (shareLeaseSelected()) {
        const guard = acquireLedgerShareLease(filePath)
        return withShareLease(guard, async () => {
          throwIfAborted(input.signal)
          const document = await readDocumentFromDisk(input)
          const value = await input.reader(document)
          throwIfAborted(input.signal)
          return value
        })
      }
      return withRecoverableFileLock({
        lockPath: `${filePath}.lock`,
        timeoutMs: LEDGER_FILE_LOCK_TIMEOUT_MS,
        staleMs: LEDGER_FILE_LOCK_STALE_MS,
        retryMs: LEDGER_FILE_LOCK_RETRY_MS,
        signal: input.signal,
        isLegacyOwnerAlive: (source) => {
          const owner = parseLedgerFileLockOwner(source)
          return owner ? isLedgerFileLockOwnerAlive(owner) : false
        },
        createTimeoutError: () => new Error(`codevalanche_workspace_ledger_lock_timeout:${filePath}.lock`),
      }, async () => {
        throwIfAborted(input.signal)
        const document = await readDocumentFromDisk(input)
        const value = await input.reader(document)
        throwIfAborted(input.signal)
        return value
      })
    }, input.signal)
  }

  async function withLedgerMutationAuthority(
    input: BoundedJsonLedgerInput,
    filePath: string,
    execute: () => Promise<TDocument>,
    recover: (error: unknown) => Promise<TDocument>,
  ): Promise<TDocument> {
    if (shareLeaseSelected()) {
      const guard = acquireLedgerShareLease(filePath)
      return withShareLease(guard, async () => {
        try {
          return await execute()
        } catch (error) {
          return recover(error)
        }
      })
    }
    return withRecoverableFileLock({
      lockPath: `${filePath}.lock`,
      timeoutMs: LEDGER_FILE_LOCK_TIMEOUT_MS,
      staleMs: LEDGER_FILE_LOCK_STALE_MS,
      retryMs: LEDGER_FILE_LOCK_RETRY_MS,
      signal: input.signal,
      isLegacyOwnerAlive: (source) => {
        const owner = parseLedgerFileLockOwner(source)
        return owner ? isLedgerFileLockOwnerAlive(owner) : false
      },
      createTimeoutError: () => new Error(`codevalanche_workspace_ledger_lock_timeout:${filePath}.lock`),
      recoverExecutionError: recover,
      acceptReleaseErrorAfterSuccessfulExecution: true,
    }, execute)
  }

  function shareLeaseSelected() {
    if (config.publicationPolicy !== AGENT_TOOL_HISTORY_SHARE_LEASE_POLICY) return false
    if (getEnvironment()[AGENT_TOOL_HISTORY_SHARE_LEASE_SOURCE_ENV] !== "1") return false
    if (getEnvironment().NODE_ENV !== "test") {
      throw new Error("workspace_share_lease_source_gate_refused")
    }
    return true
  }

  function acquireLedgerShareLease(filePath: string) {
    const paths = buildWorkspaceShareLeasePaths(filePath)
    try {
      return (testShareLeaseFactory ?? acquireWorkspaceShareLease)({
        anchorPath: paths.anchorPath,
        protocolPath: paths.protocolPath,
        targetPath: paths.targetPath,
      })
    } catch (error) {
      throw new Error("workspace_share_lease_not_ready", { cause: error })
    }
  }

  async function reconcileExpectedDocumentAfterMutationError(
    input: BoundedJsonLedgerInput,
    expectedDocument: TDocument | null,
    error: unknown,
  ): Promise<TDocument> {
    if (isAbortError(error) || expectedDocument === null) throw error
    try {
      const durableDocument = await readDocumentFromDisk(input)
      const durableExpected = parseDocument(
        JSON.parse(JSON.stringify(expectedDocument)) as unknown,
      )
      if (isDeepStrictEqual(durableDocument, durableExpected)) {
        readCache.delete(resolvePath(input.workspaceRoot))
        return durableDocument
      }
    } catch {
      // Preserve the original mutation error when durable reality cannot be
      // read and proven equal to the exact intended document.
    }
    throw error
  }

  return {
    read,
    readDocument,
    readDocumentVersioned,
    append,
    replaceAll,
    update,
    updateDocument,
    withLockedDocument,
    resolvePath,
  }
}

async function readLedgerSource(filePath: string) {
  try {
    return await fs.readFile(/*turbopackIgnore: true*/ filePath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return null
    }
    throw error
  }
}

function normalizeRelativePath(relativePath: string) {
  const normalized = relativePath.replace(/\\/g, "/").replace(/^\/+/, "")
  if (!normalized || normalized.split("/").includes("..")) {
    throw new Error(`Invalid ledger relative path: ${relativePath}`)
  }
  return normalized
}

function buildLedgerLockKey(input: BoundedJsonLedgerInput, relativePath: string) {
  const workspaceKey = input.workspaceId?.trim() || path.resolve(input.workspaceRoot)
  return `${workspaceKey}:ledger:${normalizeRelativePath(relativePath)}`
}

function compareSortKeys(left: string | number, right: string | number) {
  if (typeof left === "number" && typeof right === "number") {
    return left - right
  }
  return String(left).localeCompare(String(right))
}

function cloneLedgerValue<T>(value: T): T {
  return structuredClone(value)
}

function deepFreezeLedgerValue<T>(value: T, seen = new WeakSet<object>()): T {
  if (!value || typeof value !== "object") return value
  const object = value as object
  if (seen.has(object)) return value
  seen.add(object)
  for (const nested of Object.values(object)) {
    deepFreezeLedgerValue(nested, seen)
  }
  return Object.freeze(value)
}

type LedgerFileLockOwner = {
  token: string
  hostname: string
  pid: number
  acquiredAt: string
}

function parseLedgerFileLockOwner(source: string): LedgerFileLockOwner | null {
  try {
    const value = JSON.parse(source) as Partial<LedgerFileLockOwner>
    if (
      typeof value.token !== "string" || !value.token ||
      typeof value.hostname !== "string" || !value.hostname ||
      !Number.isInteger(value.pid) || Number(value.pid) <= 0 ||
      typeof value.acquiredAt !== "string" || !Number.isFinite(Date.parse(value.acquiredAt))
    ) {
      return null
    }
    return value as LedgerFileLockOwner
  } catch {
    return null
  }
}

function isLedgerFileLockOwnerAlive(owner: LedgerFileLockOwner) {
  // A lock from another host cannot be proven dead here, so shared workspaces
  // stay fail-closed rather than risking two concurrent writers.
  if (owner.hostname !== os.hostname()) return true
  try {
    process.kill(owner.pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}
