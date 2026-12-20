import { getEnvironment } from '../config/environment.ts'
import * as childProcess from "node:child_process"
import { readCodevalancheBackgroundProcess } from "../desktop/platform/codevalancheBackgroundProcess.ts"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { measureCodevalancheStartupWork, measureCodevalancheStartupWorkAsync } from "../observability/codevalancheStartupWork.ts"
import { PROCESS_START_SCHEMA } from "../generated/contracts/wire-constants/wire-constants.ts"
import { resolveCodevalancheWindowsSystemExecutable } from "../desktop/codevalancheWindowsExecutablePaths.ts"

let selfFingerprint: string | undefined
const legacyNativeHelpers = new Set<string>()

type ProcessStartQuery = { file: string; args: string[]; env?: NodeJS.ProcessEnv; windows?: true }
type StartTicksQuery = ProcessStartQuery & { helper: string | null }

/** The packaged native reader when this build ships one, then PowerShell. */
function windowsStartTicksQueries(pid: number): StartTicksQuery[] {
  const env = getEnvironment()
  const resources = env.CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH
  const helper = resources && path.isAbsolute(resources)
    ? path.join(resources, "runtime", "process-supervisor", "codevalanche-process-supervisor.exe")
    : null
  const queries: StartTicksQuery[] = []
  if (helper && !legacyNativeHelpers.has(helper) && fs.existsSync(/*turbopackIgnore: true*/ helper)) {
    queries.push({ file: helper, args: ["--process-start-ticks", String(pid)], helper, windows: true })
  }
  try {
    const file = resolveCodevalancheWindowsSystemExecutable("powershell.exe", env)
    const command = `$p=Get-Process -Id ${pid} -ErrorAction Stop; $p.StartTime.ToUniversalTime().Ticks.ToString()`
    queries.push({ file, args: ["-NoProfile", "-NonInteractive", "-Command", command], helper: null, windows: true })
  } catch { /* Keep the native reader if the absolute system executable cannot be derived. */ }
  return queries
}

function parseWindowsStartTicks(query: StartTicksQuery, pid: number, text: string): string | null {
  if (!query.helper) return text.trim() || null
  const result = JSON.parse(text) as { schema?: unknown; pid?: unknown; creationTicks?: unknown }
  return result.schema === PROCESS_START_SCHEMA && result.pid === pid
    && typeof result.creationTicks === "string" && /^[1-9][0-9]{0,19}$/u.test(result.creationTicks)
    ? result.creationTicks : null
}

/**
 * An older installed helper reports usage (exit 64) for this read-only mode.
 * Retain compatibility, without probing that old helper on every read. Any
 * other failure is the answer: unreadable.
 */
function isLegacyHelperRefusal(query: StartTicksQuery, exitCode: unknown): boolean {
  if (!query.helper || exitCode !== 64) return false
  legacyNativeHelpers.add(query.helper)
  return true
}

function readWindowsStartTicks(pid: number): string | null {
  for (const query of windowsStartTicksQueries(pid)) {
    try {
      return parseWindowsStartTicks(query, pid, measureCodevalancheStartupWork(
        query.helper ? "processIdentityNative" : "processIdentityPowerShell",
        () => executeProcessStartQuerySync(query),
      ))
    } catch (error) {
      if (!isLegacyHelperRefusal(query, (error as { status?: unknown }).status)) return null
    }
  }
  return null
}

/** The same queries, without blocking the caller's thread. */
async function readWindowsStartTicksAsync(pid: number): Promise<string | null> {
  for (const query of windowsStartTicksQueries(pid)) {
    try {
      return parseWindowsStartTicks(query, pid, await measureCodevalancheStartupWorkAsync(
        query.helper ? "processIdentityNative" : "processIdentityPowerShell",
        () => executeProcessStartQuery(query),
      ))
    } catch (error) {
      if (!isLegacyHelperRefusal(query, (error as { code?: unknown }).code)) return null
    }
  }
  return null
}

function posixStartQuery(pid: number, env?: NodeJS.ProcessEnv): ProcessStartQuery {
  return { file: "ps", args: ["-o", "lstart=", "-p", String(pid)], env }
}

function executeProcessStartQuerySync(query: ProcessStartQuery): string {
  return childProcess.execFileSync(query.file, query.args, {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: query.env,
    ...(query.windows ? { windowsHide: true, timeout: 5_000, maxBuffer: 4_096 } : {}),
  })
}

function executeProcessStartQuery(query: ProcessStartQuery): Promise<string> {
  return readCodevalancheBackgroundProcess(query.file, query.args, {
    encoding: "utf8", timeout: 5_000, maxBuffer: 4_096, env: query.env,
  })
}

/**
 * Reads one OS-owned process-generation identity. Self and foreign PIDs use
 * the exact same source, so a live process cannot look stale merely because
 * the observer is in a different Node process.
 */
export function readCanonicalProcessStartFingerprint(pid: number): string | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  if (pid === process.pid && selfFingerprint !== undefined) return selfFingerprint
  let fingerprint: string | null = null
  try {
    if (process.platform === "win32") {
      const ticks = readWindowsStartTicks(pid)
      fingerprint = ticks ? hashIdentity(`win32:${pid}:${ticks}`) : null
    } else if (process.platform === "linux") {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8")
      const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
      const closing = stat.lastIndexOf(")")
      const fields = stat.slice(closing + 2).trim().split(/\s+/u)
      const startTicks = fields[19]
      fingerprint = startTicks ? hashIdentity(`linux:${pid}:${bootId}:${startTicks}`) : null
    } else {
      const startedAt = executeProcessStartQuerySync(posixStartQuery(pid)).trim()
      fingerprint = startedAt ? hashIdentity(`${process.platform}:${pid}:${startedAt}`) : null
    }
  } catch {
    fingerprint = null
  }
  // Only a successful observation is stable. A transient failure must retry.
  if (pid === process.pid && fingerprint) selfFingerprint = fingerprint
  return fingerprint
}

function hashIdentity(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

/** .NET ticks (Windows) count 100 ns from 0001-01-01 UTC. */
function windowsTicksToEpochMs(ticks: string | null): number | null {
  if (!ticks || !/^[1-9][0-9]{0,19}$/u.test(ticks)) return null
  const ms = Number((BigInt(ticks) - BigInt("621355968000000000")) / BigInt(10_000))
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null
}

/**
 * `ps -o lstart` prints local wall-clock time without a zone, which is ambiguous in the hour a
 * daylight-saving fall-back repeats (a live holder read one hour off would look like a recycled pid).
 * The epoch reading therefore asks ps for UTC and parses it as UTC. The FINGERPRINT above keeps its
 * local-time text: changing it would make a lock recorded by an older running build look dead.
 */
const PS_START_UTC_ENV = { ...getEnvironment(), TZ: "UTC" }

function psStartToEpochMs(startedAt: string): number | null {
  const ms = Date.parse(`${startedAt.trim()} UTC`)
  return Number.isFinite(ms) && ms > 0 ? ms : null
}

/**
 * Lot G — G2 (REL-07 follow-up): when a FOREIGN process started, in epoch
 * milliseconds, from the same OS source as the fingerprint above, or null when
 * it cannot be read. For comparing against a start time a process recorded
 * about itself (`performance.timeOrigin`), which it can do without asking the
 * OS.
 */
export function readCanonicalProcessStartTimeMs(pid: number): number | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  try {
    if (process.platform === "win32") return windowsTicksToEpochMs(readWindowsStartTicks(pid))
    return psStartToEpochMs(executeProcessStartQuerySync(posixStartQuery(pid, PS_START_UTC_ENV)))
  } catch {
    return null
  }
}

/**
 * P1: the same answer for a caller that must keep its event loop running (an
 * async lock waiter). Same OS source, same parse, same null for unreadable.
 */
export async function readCanonicalProcessStartTimeMsAsync(pid: number): Promise<number | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  try {
    if (process.platform === "win32") return windowsTicksToEpochMs(await readWindowsStartTicksAsync(pid))
    return psStartToEpochMs(await executeProcessStartQuery(posixStartQuery(pid, PS_START_UTC_ENV)))
  } catch {
    return null
  }
}
