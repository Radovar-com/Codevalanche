import { allocateAcceptanceRoots } from "../../.reconcile/acceptance-runtime.mjs"
import path from "node:path"

export class CodevalancheUserBrowserInstalledLifecycleError extends Error {
  constructor(primaryError, cleanupErrors) {
    const primaryMessage = primaryError instanceof Error ? primaryError.message : String(primaryError || "none")
    super(`installed_acceptance_failed:primary=${primaryMessage}:cleanupErrors=${cleanupErrors.length}`)
    this.name = "CodevalancheUserBrowserInstalledLifecycleError"
    this.primaryError = primaryError
    this.cleanupErrors = Object.freeze([...cleanupErrors])
    this.cause = primaryError || cleanupErrors[0]
  }
}

// Task 5 owns this wrapper so installed-fixture failure semantics can evolve
// without changing the shared pairing/physical-device acceptance runtime.
export async function withCodevalancheUserBrowserInstalledLifecycle(options, run) {
  const allocation = await allocateAcceptanceRoots({
    prefix: options.prefix,
    count: options.stateCount,
    env: options.env,
  })
  const cleanups = []
  const abortController = new AbortController()
  let primaryError = null
  let result

  const onSignal = (name) => {
    const error = new Error(`acceptance_interrupted:${name}`)
    primaryError ??= error
    abortController.abort(error)
    process.exitCode = name === "SIGINT" ? 130 : 143
  }
  const onSigint = () => onSignal("SIGINT")
  const onSigterm = () => onSignal("SIGTERM")
  process.once("SIGINT", onSigint)
  process.once("SIGTERM", onSigterm)

  try {
    result = await run({
      ownerRoot: allocation.ownerRoot,
      stateRoots: allocation.stateRoots,
      signal: abortController.signal,
      onCleanup(cleanup) {
        if (typeof cleanup !== "function") throw new TypeError("cleanup_must_be_a_function")
        cleanups.push(cleanup)
      },
    })
  } catch (error) {
    primaryError = error
  } finally {
    process.removeListener("SIGINT", onSigint)
    process.removeListener("SIGTERM", onSigterm)
  }

  const cleanupErrors = []
  for (const cleanup of [...cleanups].reverse()) {
    try {
      await cleanup()
    } catch (error) {
      cleanupErrors.push(error)
    }
  }
  try {
    await allocation.cleanup()
  } catch (error) {
    cleanupErrors.push(error)
  }
  if (typeof options.afterCleanup === "function") {
    try {
      await options.afterCleanup({
        ownerRoot: allocation.ownerRoot,
        stateRoots: allocation.stateRoots,
        primaryError,
      })
    } catch (error) {
      cleanupErrors.push(error)
    }
  }
  if (primaryError || cleanupErrors.length > 0) {
    throw new CodevalancheUserBrowserInstalledLifecycleError(primaryError, cleanupErrors)
  }
  return result
}

export function evaluateCodevalancheProtectedProcessInterval(_evidence, options = {}) {
  const errors = []
  const ready = Date.parse(_evidence?.readyAt)
  const stopped = Date.parse(_evidence?.stoppedAt)
  if (!Number.isFinite(ready) || !Number.isFinite(stopped) || stopped < ready) {
    errors.push("protected_process_monitor_interval_invalid")
  }
  for (const event of _evidence?.events || []) {
    const observed = Date.parse(event?.observedAt)
    if (!Number.isFinite(observed) || observed < ready || observed > stopped) {
      errors.push("protected_process_monitor_event_time_invalid")
    }
    if (String(event?.processName || "").toLowerCase() === "codevalanche.exe") {
      const owned = insideOrEqual(options.installRoot, event.executablePath)
        && containsPath(event.commandLine, options.installRoot)
        && (!options.rootPid || event.processId === options.rootPid)
      if (!owned) errors.push("protected_codevalanche_started_during_acceptance")
    }
  }
  return { ok: errors.length === 0, errors: [...new Set(errors)] }
}

export async function terminateVerifiedCodevalancheFixtureProcesses(input) {
  const killedPids = []
  const errors = []
  for (const expected of input.expectedProcesses) {
    const current = await input.readCurrent(expected.pid)
    if (!current) {
      errors.push(`pid_exited_before_cleanup:${expected.pid}`)
      continue
    }
    const expectedPathMatches = expected.executablePath === null
      || pathsEqual(expected.executablePath, current.executablePath)
    const expectedCommandMatches = expected.commandLine === null
      || expected.commandLine === current.commandLine
    const currentOwned = insideOrEqual(input.installRoot, current.executablePath)
      || containsPath(current.commandLine, input.installRoot)
      || containsPath(current.commandLine, input.profileRoot)
    if (!expectedPathMatches || !expectedCommandMatches || !currentOwned) {
      errors.push(`pid_reused_or_foreign:${expected.pid}`)
      continue
    }
    await input.kill(expected.pid)
    killedPids.push(expected.pid)
  }
  return { killedPids, errors }
}

function containsPath(value, root) {
  return typeof value === "string" && typeof root === "string"
    && value.toLowerCase().includes(root.toLowerCase())
}

function insideOrEqual(root, candidate) {
  if (typeof root !== "string" || typeof candidate !== "string") return false
  const relative = path.relative(path.resolve(root), path.resolve(candidate))
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
}

function pathsEqual(left, right) {
  return typeof left === "string" && typeof right === "string"
    && left.replaceAll("/", "\\").toLowerCase() === right.replaceAll("/", "\\").toLowerCase()
}
