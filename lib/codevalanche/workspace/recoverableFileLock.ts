import { randomUUID } from "node:crypto"
import fsSync from "node:fs"
import fs from "node:fs/promises"
import { moveEntrySync } from "../../../desktop/bridge/durable-file-io.mjs"
import path from "node:path"

import { lockSync } from "proper-lockfile"

import { delayWithAbort, throwIfAborted } from "../../ai/abort.ts"
import { resolveCodevalancheKernelHostPath } from "../../desktop/codevalancheKernelHostPath.ts"
import { requestFromKernelHost } from "../../desktop/codevalancheNativeKernelHostPool.ts"

export type RecoverableFileLockOptions = {
  lockPath: string
  timeoutMs: number
  staleMs: number
  retryMs: number
  signal?: AbortSignal
  isLegacyOwnerAlive(source: string): boolean
  createTimeoutError(): Error
}

const MIGRATION_LOCK_STALE_MS = 10_000

/**
 * Cross-process lock backed by an atomic lock directory and an mtime heartbeat.
 *
 * Codevalanche previously used a lock file plus a second `.cleanup` lock file. A
 * process crash could orphan both and make recovery impossible. The migration
 * step below only handles that legacy file shape; all current asynchronous
 * ownership and stale recovery is delegated to Rust's compatible directory
 * protocol.
 */
export async function withRecoverableFileLock<T>(
  options: RecoverableFileLockOptions & {
    /**
     * Runs before ownership is released. A successful recovery replaces the
     * failed callback result; throwing preserves failure.
     */
    recoverExecutionError?: (error: unknown) => Promise<T>
    /**
     * The callback's returned value is a mutation commit receipt. A later
     * release failure must not rewrite that committed outcome as failure.
     */
    acceptReleaseErrorAfterSuccessfulExecution?: boolean
  },
  callback: () => Promise<T>,
): Promise<T> {
  await fs.mkdir(/*turbopackIgnore: true*/ path.dirname(options.lockPath), { recursive: true })
  const startedAt = Date.now()
  let compromisedError: Error | null = null
  let leaseId: string | null = null
  const executablePath = resolveCodevalancheKernelHostPath()
  if (!executablePath) throw new Error("Workspace file-lock Rust authority is unavailable.")

  while (!leaseId) {
    throwIfAborted(options.signal)
    recoverLegacyFileLockSync(options)
    throwIfAborted(options.signal)
    const reply = await requestFromKernelHost({
      executablePath,
      capabilities: ["workspace_write"],
      timeoutMs: 5_000,
      request: {
        type: "fsLockTryAcquire",
        path: options.lockPath,
        staleMs: options.staleMs,
        nowMs: Date.now(),
      },
    })
    if (reply.result === "lockAcquired" && typeof reply.leaseId === "string"
      && reply.leaseId.length > 0 && reply.leaseId.length <= 160) {
      leaseId = reply.leaseId
      if (options.signal?.aborted) {
        await releaseNativeFileLock(executablePath, leaseId)
        throwIfAborted(options.signal)
      }
      break
    }
    if (reply.result !== "lockBusy") {
      throw new Error("Workspace file-lock Rust authority returned an uncorroborated acquire receipt.")
    }
    if (Date.now() - startedAt >= options.timeoutMs) throw options.createTimeoutError()
    await delayWithAbort(options.retryMs, options.signal)
  }

  const heartbeat = startNativeFileLockHeartbeat({
    executablePath,
    leaseId,
    staleMs: options.staleMs,
    onCompromised: (error) => {
      compromisedError = error
    },
  })

  let value: T | undefined
  let executionFailed = false
  let executionError: unknown
  try {
    throwIfAborted(options.signal)
    if (compromisedError) throw compromisedError
    value = await callback()
    if (compromisedError) throw compromisedError
  } catch (error) {
    if (options.recoverExecutionError) {
      try {
        value = await options.recoverExecutionError(error)
      } catch (recoveryError) {
        executionFailed = true
        executionError = recoveryError
      }
    } else {
      executionFailed = true
      executionError = error
    }
  }
  await heartbeat.stop()
  try {
    await releaseNativeFileLock(executablePath, leaseId)
  } catch (error) {
    // A compromised lease may already be unavailable to release. Preserve the
    // compromise error instead of masking it with the secondary release error.
    if (
      !options.acceptReleaseErrorAfterSuccessfulExecution
      && !compromisedError
      && !executionFailed
    ) {
      executionFailed = true
      executionError = error
    }
  }
  if (!executionFailed && compromisedError) throw compromisedError
  if (executionFailed) throw executionError
  return value as T
}

function startNativeFileLockHeartbeat(input: {
  executablePath: string
  leaseId: string
  staleMs: number
  onCompromised(error: Error): void
}) {
  let active = true
  let timer: ReturnType<typeof setTimeout> | null = null
  let inFlight: Promise<void> | null = null
  const schedule = () => {
    if (!active) return
    timer = setTimeout(() => {
      timer = null
      inFlight = heartbeatNativeFileLock(input.executablePath, input.leaseId)
        .catch((error: unknown) => {
          active = false
          input.onCompromised(error instanceof Error ? error : new Error(String(error)))
        })
        .finally(() => {
          inFlight = null
          schedule()
        })
    }, lockHeartbeatMs(input.staleMs))
    timer.unref?.()
  }
  schedule()
  return {
    stop: async () => {
      active = false
      if (timer) clearTimeout(timer)
      await inFlight
    },
  }
}

async function heartbeatNativeFileLock(executablePath: string, leaseId: string) {
  const reply = await requestFromKernelHost({
    executablePath,
    capabilities: ["workspace_write"],
    timeoutMs: 5_000,
    request: { type: "fsLockHeartbeat", leaseId, nowMs: Date.now() },
  })
  if (reply.result !== "lockHeartbeat" || reply.leaseId !== leaseId) {
    throw new Error("Workspace file-lock Rust authority returned an uncorroborated heartbeat.")
  }
}

async function releaseNativeFileLock(executablePath: string, leaseId: string) {
  const reply = await requestFromKernelHost({
    executablePath,
    capabilities: ["workspace_write"],
    timeoutMs: 5_000,
    request: { type: "fsLockRelease", leaseId },
  })
  if (reply.result !== "lockReleased" || reply.leaseId !== leaseId) {
    throw new Error("Workspace file-lock Rust authority returned an uncorroborated release.")
  }
}

export function withRecoverableFileLockSync<T>(
  options: RecoverableFileLockOptions,
  callback: () => T,
): T {
  fsSync.mkdirSync(/*turbopackIgnore: true*/ path.dirname(options.lockPath), { recursive: true })
  const startedAt = Date.now()
  let compromisedError: Error | null = null
  let releaseLock: (() => void) | null = null

  while (!releaseLock) {
    recoverLegacyFileLockSync(options)
    try {
      releaseLock = lockSync(options.lockPath, {
        lockfilePath: options.lockPath,
        realpath: false,
        stale: options.staleMs,
        update: lockHeartbeatMs(options.staleMs),
        retries: 0,
        onCompromised: (error) => {
          compromisedError = error
        },
      })
    } catch (error) {
      if (!isRetryableLockError(error)) throw error
      if (Date.now() - startedAt >= options.timeoutMs) throw options.createTimeoutError()
      waitSync(options.retryMs)
    }
  }

  let value: T | undefined
  let executionFailed = false
  let executionError: unknown
  try {
    if (compromisedError) throw compromisedError
    value = callback()
    if (compromisedError) throw compromisedError
  } catch (error) {
    executionFailed = true
    executionError = error
  }
  try {
    releaseLock()
  } catch (error) {
    if (!compromisedError && !executionFailed) {
      executionFailed = true
      executionError = error
    }
  }
  if (!executionFailed && compromisedError) throw compromisedError
  if (executionFailed) throw executionError
  return value as T
}

function recoverLegacyFileLockSync(options: RecoverableFileLockOptions) {
  const initialStats = lstatOrNullSync(options.lockPath)
  if (!initialStats?.isFile()) return

  let releaseMigrationLock: (() => void) | null = null
  try {
    releaseMigrationLock = lockSync(migrationTarget(options.lockPath), {
      lockfilePath: migrationLockPath(options.lockPath),
      realpath: false,
      stale: MIGRATION_LOCK_STALE_MS,
      update: lockHeartbeatMs(MIGRATION_LOCK_STALE_MS),
      retries: 0,
    })
  } catch (error) {
    if (isRetryableLockError(error)) return
    throw error
  }

  const quarantinePath = `${options.lockPath}.legacy-stale.${process.pid}.${randomUUID()}`
  try {
    const observedStats = lstatOrNullSync(options.lockPath)
    if (!observedStats?.isFile()) return
    const observedSource = fsSync.readFileSync(/*turbopackIgnore: true*/ options.lockPath, "utf8")
    if (Date.now() - observedStats.mtimeMs <= options.staleMs) return
    if (isLegacyOwnerAlive(options, observedSource)) return

    const currentStats = lstatOrNullSync(options.lockPath)
    if (!currentStats?.isFile() || !sameFileIdentity(observedStats, currentStats)) return
    if (fsSync.readFileSync(/*turbopackIgnore: true*/ options.lockPath, "utf8") !== observedSource) return

    moveEntrySync(options.lockPath, quarantinePath)
    fsSync.rmSync(/*turbopackIgnore: true*/ quarantinePath, { force: true })
    fsSync.rmSync(/*turbopackIgnore: true*/ `${options.lockPath}.cleanup`, { force: true, recursive: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  } finally {
    try {
      fsSync.rmSync(/*turbopackIgnore: true*/ quarantinePath, { force: true })
    } catch {
      // A failed best-effort quarantine cleanup must not hide lock release.
    }
    releaseMigrationLock()
  }
}

function isLegacyOwnerAlive(options: RecoverableFileLockOptions, source: string) {
  try {
    return options.isLegacyOwnerAlive(source)
  } catch {
    // Unknown legacy ownership remains fail-closed.
    return true
  }
}

function sameFileIdentity(left: Awaited<ReturnType<typeof fs.lstat>>, right: Awaited<ReturnType<typeof fs.lstat>>) {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeMs === right.mtimeMs
}

function lstatOrNullSync(filePath: string) {
  try {
    return fsSync.lstatSync(/*turbopackIgnore: true*/ filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
}

function migrationTarget(lockPath: string) {
  return `${lockPath}.migration-target`
}

function migrationLockPath(lockPath: string) {
  return `${lockPath}.migration`
}

function lockHeartbeatMs(staleMs: number) {
  return Math.max(1_000, Math.floor(staleMs / 3))
}

function isRetryableLockError(error: unknown) {
  const code = (error as NodeJS.ErrnoException)?.code
  return code === "ELOCKED" ||
    code === "EEXIST" ||
    code === "ENOTDIR" ||
    code === "ENOTEMPTY" ||
    code === "EPERM" ||
    code === "EACCES"
}

function waitSync(milliseconds: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds)
}
