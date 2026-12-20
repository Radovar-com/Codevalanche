import { randomUUID } from "node:crypto"
import fs from "node:fs"
import { createExclusiveFileSync, moveEntrySync } from "../../desktop/bridge/durable-file-io.mjs"
import path from "node:path"

import { readCanonicalProcessStartFingerprint } from "./processStartIdentity.ts"
import { CodevalancheRuntimeError, isCodevalancheRuntimeError } from "./runtimeErrors.ts"

type ProcessGenerationLockOwner = Readonly<{
  format: "codevalanche-process-generation-lock/v1"
  pid: number
  processStartFingerprint: string
  nonce: string
  createdAt: string
}>

/** Atomic directory publish + generation-fenced stale takeover. */
export function withProcessGenerationLock<T>(input: {
  lockPath: string
  busyCode: string
  now?: () => Date
  beforeStaleTakeover?: (owner: ProcessGenerationLockOwner) => void
}, execute: () => T): T {
  const release = acquireProcessGenerationLock(input)
  try { return execute() } finally { release() }
}

export function acquireProcessGenerationLock(input: {
  lockPath: string
  busyCode: string
  now?: () => Date
  beforeStaleTakeover?: (owner: ProcessGenerationLockOwner) => void
}): () => void {
  const fingerprint = readCanonicalProcessStartFingerprint(process.pid)
  if (!fingerprint) throw new CodevalancheRuntimeError("codevalanche_process_generation_identity_unavailable")
  const owner: ProcessGenerationLockOwner = Object.freeze({
    format: "codevalanche-process-generation-lock/v1",
    pid: process.pid,
    processStartFingerprint: fingerprint,
    nonce: randomUUID(),
    createdAt: (input.now ?? (() => new Date()))().toISOString(),
  })
  fs.mkdirSync(path.dirname(input.lockPath), { recursive: true })
  const candidatePath = `${input.lockPath}.candidate.${owner.nonce}`
  fs.mkdirSync(candidatePath)
  createExclusiveFileSync(path.join(candidatePath, "owner.json"), `${JSON.stringify(owner)}\n`)
  syncDirectoryBestEffort(candidatePath)

  const publish = () => {
    try {
      // One attempt: a rename refused because the lock exists is the answer, not contention to wait out.
      moveEntrySync(candidatePath, input.lockPath, { budgetMs: 0 })
      syncDirectoryBestEffort(path.dirname(input.lockPath))
      return true
    } catch (error) {
      if (fs.existsSync(input.lockPath)) return false
      throw error
    }
  }
  let acquired = false
  try {
    acquired = publish()
    if (!acquired) {
      let existing: ProcessGenerationLockOwner
      try {
        existing = readOwner(input.lockPath)
      } catch (error) {
        // Unknown bytes and an I/O failure are different facts. Only actual
        // malformed content (or a missing legacy owner) permits quarantine.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT"
          && !isCodevalancheRuntimeError(error, "codevalanche_process_generation_lock_corrupt")) {
          throw new CodevalancheRuntimeError(input.busyCode)
        }
        const quarantine = `${input.lockPath}.corrupt.${owner.nonce}`
        try { moveEntrySync(input.lockPath, quarantine) } catch {
          throw new CodevalancheRuntimeError(input.busyCode)
        }
        syncDirectoryBestEffort(path.dirname(input.lockPath))
        acquired = publish()
        if (!acquired) throw new CodevalancheRuntimeError(input.busyCode)
        existing = owner
      }
      if (!acquired) {
        // Lot G — G2 (REL-26): a lock this process already released, whose
        // deletion failed, is this process's own leftover, not a live owner.
        const ownLeftover = existing.pid === process.pid && releasedOwnNonces.has(existing.nonce)
        const alive = !ownLeftover && isProcessAlive(existing.pid)
        const observed = alive ? readCanonicalProcessStartFingerprint(existing.pid) : null
        // A dead PID is stale. A live PID whose generation cannot be read is
        // fail-closed busy; only a proven generation mismatch is reclaimable.
        if (alive && (observed === null || observed === existing.processStartFingerprint)) {
          throw new CodevalancheRuntimeError(input.busyCode)
        }
        input.beforeStaleTakeover?.(existing)
        const quarantine = `${input.lockPath}.stale.${existing.nonce}`
        try { moveEntrySync(input.lockPath, quarantine) } catch {
          throw new CodevalancheRuntimeError(input.busyCode)
        }
        syncDirectoryBestEffort(path.dirname(input.lockPath))
        acquired = publish()
        if (!acquired) throw new CodevalancheRuntimeError(input.busyCode)
      }
    }
  } catch (error) {
    fs.rmSync(candidatePath, { recursive: true, force: true })
    throw error
  }

  let released = false
  return () => {
    if (released) return
    released = true
    let current: ProcessGenerationLockOwner | null = null
    try { current = readOwner(input.lockPath) } catch { /* gone, or no longer ours to judge */ }
    if (current?.nonce === owner.nonce) {
      // Lot G — G2 (REL-26): retried, remembered and logged. One swallowed
      // EBUSY/EPERM (an antivirus scan, an indexer) used to leave this live
      // process refused as "busy" by its own lock until a restart.
      releasedOwnNonces.add(owner.nonce)
      const failure = removeLockDirectoryWithRetries(input.lockPath)
      if (failure === null) {
        releasedOwnNonces.delete(owner.nonce)
        syncDirectoryBestEffort(path.dirname(input.lockPath))
      } else {
        reportProcessGenerationLockReleaseFailure(input.lockPath, failure)
      }
    }
    fs.rmSync(candidatePath, { recursive: true, force: true })
  }
}

/**
 * Lot G — G2 (REL-26): nonces of acquisitions this process released whose lock
 * directory could not be deleted. The next acquire of that path in this process
 * reclaims such a lock (quarantine, then publish) instead of reading its own
 * pid and generation as a live owner. A lock held by an acquisition that has
 * NOT been released is never in this set, so it stays busy.
 */
const releasedOwnNonces = new Set<string>()

const LOCK_RELEASE_ATTEMPTS = 5
const LOCK_RELEASE_RETRY_MS = 50

function removeLockDirectoryWithRetries(lockPath: string): unknown {
  let lastError: unknown = null
  for (let attempt = 0; attempt < LOCK_RELEASE_ATTEMPTS; attempt += 1) {
    if (attempt > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_RELEASE_RETRY_MS)
    try {
      fs.rmSync(lockPath, { recursive: true, force: true })
      return null
    } catch (error) {
      lastError = error
    }
  }
  return lastError
}

function reportProcessGenerationLockReleaseFailure(lockPath: string, error: unknown): void {
  const code = (error as NodeJS.ErrnoException | null)?.code ?? "unknown"
  void import("../observability/logger.ts").then(({ createLogger }) => {
    createLogger("codevalanche.runtime.process-generation-lock").warn({
      msg: "process generation lock could not be released; this process will reclaim it on its next acquire",
      lock: path.basename(lockPath),
      code,
    })
  }).catch(() => undefined)
}

function isProcessAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

function syncDirectoryBestEffort(directory: string): void {
  let fd: number | null = null
  try {
    fd = fs.openSync(directory, "r")
    fs.fsyncSync(fd)
  } catch {
    // Windows may refuse directory fsync; owner.json itself is already synced.
  } finally {
    if (fd !== null) fs.closeSync(fd)
  }
}

function readOwner(lockPath: string): ProcessGenerationLockOwner {
  let value: unknown
  const raw = fs.readFileSync(path.join(lockPath, "owner.json"), "utf8")
  try { value = JSON.parse(raw) } catch {
    throw new CodevalancheRuntimeError("codevalanche_process_generation_lock_corrupt")
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CodevalancheRuntimeError("codevalanche_process_generation_lock_corrupt")
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  const expected = ["createdAt", "format", "nonce", "pid", "processStartFingerprint"].sort()
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index]) ||
    (record.format !== "codevalanche-process-generation-lock/v1" &&
      record.format !== "creator-process-generation-lock/v1") ||
    !Number.isSafeInteger(record.pid) || Number(record.pid) <= 0 ||
    typeof record.processStartFingerprint !== "string" || !/^[a-f0-9]{64}$/u.test(record.processStartFingerprint) ||
    typeof record.nonce !== "string" || !/^[a-f0-9-]{36}$/iu.test(record.nonce) ||
    !Number.isFinite(Date.parse(String(record.createdAt)))) {
    throw new CodevalancheRuntimeError("codevalanche_process_generation_lock_corrupt")
  }
  return {
    format: "codevalanche-process-generation-lock/v1",
    pid: record.pid as number,
    processStartFingerprint: record.processStartFingerprint as string,
    nonce: record.nonce as string,
    createdAt: record.createdAt as string,
  }
}
