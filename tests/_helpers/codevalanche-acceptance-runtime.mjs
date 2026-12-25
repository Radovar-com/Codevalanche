import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join, relative, resolve } from "node:path"
import { getEnvironment } from "../../lib/config/environment.ts"

const CALLER_ROOT_KEYS = ["PAIRING_STATE_ROOT", "PAIRING_FOREIGN_STATE"]
const SAFE_PREFIX = /^[a-z0-9][a-z0-9-]{2,63}$/

function refuseCallerOwnedRoots(env) {
  const supplied = CALLER_ROOT_KEYS.filter((key) => typeof env?.[key] === "string" && env[key].trim())
  if (supplied.length > 0) {
    throw new Error(`caller_owned_state_root_forbidden:${supplied.join(",")}`)
  }
}

function assertOwnedRoot(ownerRoot, prefix) {
  const scratch = resolve(tmpdir())
  const candidate = resolve(ownerRoot)
  const fromScratch = relative(scratch, candidate)
  if (!fromScratch || fromScratch.startsWith("..") || fromScratch.includes("/../")) {
    throw new Error("acceptance_root_outside_system_scratch")
  }
  if (!basename(candidate).startsWith(`${prefix}-`)) {
    throw new Error("acceptance_root_prefix_mismatch")
  }
}

/** Allocate every private-key root ourselves. Caller-selected roots are refused. */
export async function allocateAcceptanceRoots({ prefix, count, env = getEnvironment() }) {
  refuseCallerOwnedRoots(env)
  if (!SAFE_PREFIX.test(prefix)) throw new Error("acceptance_root_prefix_invalid")
  if (!Number.isInteger(count) || count < 1 || count > 4) {
    throw new Error("acceptance_root_count_invalid")
  }

  const ownerRoot = await mkdtemp(join(tmpdir(), `${prefix}-`))
  const stateRoots = []
  let cleaned = false
  try {
    for (let index = 0; index < count; index += 1) {
      stateRoots.push(await mkdtemp(join(ownerRoot, "state-")))
    }
  } catch (error) {
    await rm(ownerRoot, { recursive: true, force: true })
    throw error
  }

  return {
    ownerRoot,
    stateRoots,
    async cleanup() {
      if (cleaned) return
      cleaned = true
      assertOwnedRoot(ownerRoot, prefix)
      await rm(ownerRoot, { recursive: true, force: true })
    },
  }
}

/** Close an HTTP(S) server, including idle keep-alive sockets, without hanging. */
export async function closeNodeServer(server) {
  if (!server) return
  server.closeAllConnections?.()
  await new Promise((resolvePromise) => {
    try {
      server.close(() => resolvePromise())
    } catch {
      resolvePromise()
    }
  })
}

export function waitForAcceptanceAbort(signal) {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((_, rejectPromise) => {
    signal.addEventListener("abort", () => rejectPromise(signal.reason), { once: true })
  })
}

/**
 * Own signal handlers, resource cleanup, and private roots for one driver run.
 * Cleanup is idempotent because a signal and the surrounding finally may race.
 */
export async function withAcceptanceLifecycle(options, run) {
  const allocation = await allocateAcceptanceRoots({
    prefix: options.prefix,
    count: options.stateCount,
    env: options.env,
  })
  const cleanups = []
  const abortController = new AbortController()
  let finishing = null

  const finish = () => {
    if (finishing) return finishing
    finishing = (async () => {
      const errors = []
      for (const cleanup of [...cleanups].reverse()) {
        try {
          await cleanup()
        } catch (error) {
          errors.push(error)
        }
      }
      try {
        await allocation.cleanup()
      } catch (error) {
        errors.push(error)
      }
      if (errors.length > 0) throw new AggregateError(errors, "acceptance_cleanup_failed")
    })()
    return finishing
  }

  const onSignal = (name) => {
    const error = new Error(`acceptance_interrupted:${name}`)
    abortController.abort(error)
    process.exitCode = name === "SIGINT" ? 130 : 143
    void finish().catch((cleanupError) => {
      console.error(cleanupError)
      process.exitCode = 1
    })
  }
  const onSigint = () => onSignal("SIGINT")
  const onSigterm = () => onSignal("SIGTERM")
  process.once("SIGINT", onSigint)
  process.once("SIGTERM", onSigterm)

  try {
    return await run({
      ownerRoot: allocation.ownerRoot,
      stateRoots: allocation.stateRoots,
      signal: abortController.signal,
      onCleanup(cleanup) {
        if (typeof cleanup !== "function") throw new TypeError("cleanup_must_be_a_function")
        cleanups.push(cleanup)
      },
    })
  } finally {
    process.removeListener("SIGINT", onSigint)
    process.removeListener("SIGTERM", onSigterm)
    await finish()
    for (const root of allocation.stateRoots) {
      if (existsSync(root)) throw new Error("acceptance_cleanup_incomplete")
    }
  }
}
