import { randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

import { readCanonicalProcessStartFingerprint } from "../runtime/processStartIdentity.ts"
import { removeFileDurablySync, writeJsonFileAtomicSync } from
  "../codevalanche/workspace/workspaceAtomicWriteSync.ts"
import { withCodevalancheFileLock } from "./codevalancheFileLock.ts"
import { notifyCodevalancheAgentWorkerReleased } from "./codevalancheAgentAvailabilityChanges.ts"
import type { CodevalancheAgentToolOperationRuntimeIdentity } from "./codevalancheAgentToolOperationEnvelope.ts"

export const CODEVALANCHE_AGENT_RUN_WORKER_LEASE_TTL_MS = 2_000
export const CODEVALANCHE_AGENT_RUN_WORKER_HEARTBEAT_MS = 500

export type CodevalancheAgentRunWorkerLeaseSnapshot = Readonly<{
  v: 1
  runId: string
  ownerId: string
  runtimeInstanceId: string
  processId: number
  processScope?: "shared_runtime" | "exclusive_run"
  processStartFingerprint: string
  token: string
  acquiredAt: string
  heartbeatAt: string
  expiresAt: string
}>

type CodevalancheAgentRunWorkerLeaseLivenessProbes = Readonly<{
  nowMs: number
  isProcessAlive: (pid: number) => boolean
  readProcessStartFingerprint: (pid: number) => string | null
}>

export type CodevalancheAgentRunWorkerLeaseHandle = Readonly<{
  release(): void
}>

export function resolveCodevalancheAgentRunWorkerLeasePath(rootDir: string, runId: string): string {
  return path.join(path.resolve(rootDir), "worker-leases", `${encodeURIComponent(requireRunId(runId))}.worker.json`)
}

export function claimCodevalancheAgentRunWorkerLease(input: {
  rootDir: string
  runId: string
  runtimeIdentity: CodevalancheAgentToolOperationRuntimeIdentity
}): CodevalancheAgentRunWorkerLeaseHandle {
  const snapshot = claimCodevalancheAgentRunWorkerLeaseForProcess({ ...input, processId: process.pid,
    processStartFingerprint: readCanonicalProcessStartFingerprint(process.pid) })
  const { token } = snapshot
  const leasePath = resolveCodevalancheAgentRunWorkerLeasePath(input.rootDir, input.runId)

  let released = false
  let releaseRequested = false
  let heartbeat: NodeJS.Timeout
  const completeReleaseIfConfirmed = (): boolean => {
    if (released) return true
    try {
      withWorkerLeaseLock(leasePath, () => {
        const current = readCodevalancheAgentRunWorkerLease(leasePath)
        if (current === "invalid") throw new Error("run_worker_lease_cleanup_unconfirmed")
        if (current && current.token === token) {
          removeFileDurablySync(leasePath)
        }
        const confirmed = readCodevalancheAgentRunWorkerLease(leasePath)
        if (
          confirmed === "invalid"
          || (confirmed && confirmed.token === token)
        ) throw new Error("run_worker_lease_cleanup_unconfirmed")
      })
      released = true
      clearInterval(heartbeat)
      notifyCodevalancheAgentWorkerReleased(snapshot.runId)
      return true
    } catch {
      return false
    }
  }
  heartbeat = setInterval(() => {
    if (releaseRequested) {
      // Once terminal cleanup is requested this timer becomes the retained
      // cleanup supervisor. It never refreshes a lease for completed work and
      // keeps retrying until owned deletion or a token-safe handoff is observed.
      completeReleaseIfConfirmed()
      return
    }
    try {
      refreshCodevalancheAgentRunWorkerLeaseIfOwned({ rootDir: input.rootDir, expected: snapshot })
    } catch {
      // The process identity remains authoritative after expiry. A failed
      // heartbeat must never let another runtime falsely terminalize it.
    }
  }, CODEVALANCHE_AGENT_RUN_WORKER_HEARTBEAT_MS)
  heartbeat.unref?.()
  return Object.freeze({
    release() {
      if (released || releaseRequested) return
      releaseRequested = true
      completeReleaseIfConfirmed()
    },
  })
}

/** Persistence primitive shared by the legacy caller and the owned I/O worker. */
export function claimCodevalancheAgentRunWorkerLeaseForProcess(input: {
  rootDir: string; runId: string; runtimeIdentity: CodevalancheAgentToolOperationRuntimeIdentity
  processId: number; processStartFingerprint: string | null
}): CodevalancheAgentRunWorkerLeaseSnapshot {
  if (!Number.isSafeInteger(input.processId) || input.processId <= 0 || !isFingerprint(input.processStartFingerprint)) {
    throw new Error("run_worker_process_identity_unavailable")
  }
  if ((input.processId !== process.pid && input.processId !== process.ppid)
    || readCanonicalProcessStartFingerprint(input.processId) !== input.processStartFingerprint) {
    throw new Error("run_worker_process_identity_unavailable")
  }
  const acquiredAt = new Date().toISOString()
  const snapshot: CodevalancheAgentRunWorkerLeaseSnapshot = {
    v: 1, runId: requireRunId(input.runId), ownerId: requireIdentity(input.runtimeIdentity.ownerId, "owner"),
    runtimeInstanceId: requireIdentity(input.runtimeIdentity.runtimeInstanceId, "runtime"), processId: input.processId,
    processScope: "shared_runtime", processStartFingerprint: input.processStartFingerprint, token: randomUUID(),
    acquiredAt, heartbeatAt: acquiredAt, expiresAt: addMs(acquiredAt, CODEVALANCHE_AGENT_RUN_WORKER_LEASE_TTL_MS),
  }
  const leasePath = resolveCodevalancheAgentRunWorkerLeasePath(input.rootDir, input.runId)
  withWorkerLeaseLock(leasePath, () => {
    const liveness = classifyCodevalancheAgentRunWorkerLease(readCodevalancheAgentRunWorkerLease(leasePath), defaultLivenessProbes())
    if (liveness === "live" || liveness === "unknown") throw new Error(`run_worker_lease_held:${input.runId}`)
    writeJsonFileAtomicSync(leasePath, snapshot)
  })
  return snapshot
}

function sameLeaseOwner(current: CodevalancheAgentRunWorkerLeaseSnapshot, expected: CodevalancheAgentRunWorkerLeaseSnapshot): boolean {
  return current.token === expected.token && current.runId === expected.runId && current.ownerId === expected.ownerId
    && current.runtimeInstanceId === expected.runtimeInstanceId && current.processId === expected.processId
    && current.processStartFingerprint === expected.processStartFingerprint
}
function assertLocalLeaseExecution(expected: CodevalancheAgentRunWorkerLeaseSnapshot): void {
  if (expected.processId !== process.pid && expected.processId !== process.ppid) throw new Error("run_worker_process_identity_unavailable")
}
export function refreshCodevalancheAgentRunWorkerLeaseIfOwned(input: {
  rootDir: string; expected: CodevalancheAgentRunWorkerLeaseSnapshot
}): "refreshed" | "superseded" | "missing" {
  assertLocalLeaseExecution(input.expected)
  const leasePath = resolveCodevalancheAgentRunWorkerLeasePath(input.rootDir, input.expected.runId)
  return withWorkerLeaseLock(leasePath, () => {
    const current = readCodevalancheAgentRunWorkerLease(leasePath)
    if (current === "invalid") throw new Error("run_worker_lease_state_unknown")
    if (!current) return "missing"
    if (!sameLeaseOwner(current, input.expected)) return "superseded"
    const heartbeatAt = new Date().toISOString()
    writeJsonFileAtomicSync(leasePath, { ...current, heartbeatAt,
      expiresAt: addMs(heartbeatAt, CODEVALANCHE_AGENT_RUN_WORKER_LEASE_TTL_MS) }, { budgetMs: 100 })
    return "refreshed"
  })
}
export function releaseCodevalancheAgentRunWorkerLeaseIfOwned(input: {
  rootDir: string; expected: CodevalancheAgentRunWorkerLeaseSnapshot
}): "released" | "superseded" | "missing" {
  assertLocalLeaseExecution(input.expected)
  const leasePath = resolveCodevalancheAgentRunWorkerLeasePath(input.rootDir, input.expected.runId)
  return withWorkerLeaseLock(leasePath, () => {
    const current = readCodevalancheAgentRunWorkerLease(leasePath)
    if (current === "invalid") throw new Error("run_worker_lease_state_unknown")
    if (!current) return "missing"
    if (!sameLeaseOwner(current, input.expected)) return "superseded"
    removeFileDurablySync(leasePath)
    const confirmed = readCodevalancheAgentRunWorkerLease(leasePath)
    if (confirmed === "invalid" || confirmed?.token === input.expected.token) throw new Error("run_worker_lease_cleanup_unconfirmed")
    return "released"
  })
}

export type CodevalancheAgentRunWorkerLeaseLiveness = "live" | "dead" | "missing" | "unknown"

/**
 * The full classification, not the boolean.
 *
 * `isCodevalancheAgentRunWorkerLeaseActive` folds "unknown" into "active" because
 * its callers are deciding whether it is safe to MUTATE, and there "we cannot
 * tell" must behave like "yes". Session recovery is deciding what to TELL the
 * user, and there the same fold would print "still running" over a lease we
 * simply failed to read. Both readings are correct for their own question, so
 * the classification is exposed and each caller answers its own.
 */
export function readCodevalancheAgentRunWorkerLeaseLiveness(input: {
  rootDir: string
  runId: string
  nowMs?: number
  isProcessAlive?: (pid: number) => boolean
  readProcessStartFingerprint?: (pid: number) => string | null
}): CodevalancheAgentRunWorkerLeaseLiveness {
  const lease = readCodevalancheAgentRunWorkerLease(
    resolveCodevalancheAgentRunWorkerLeasePath(input.rootDir, input.runId),
  )
  return classifyCodevalancheAgentRunWorkerLease(lease, {
    nowMs: input.nowMs ?? Date.now(),
    isProcessAlive: input.isProcessAlive ?? isProcessAlive,
    readProcessStartFingerprint:
      input.readProcessStartFingerprint ?? readCanonicalProcessStartFingerprint,
  })
}

/** The lease names this very process: the run belongs to the app that is asking. */
export function isCodevalancheAgentRunWorkerLeaseHeldHere(input: { rootDir: string; runId: string }): boolean {
  const lease = readCodevalancheAgentRunWorkerLease(
    resolveCodevalancheAgentRunWorkerLeasePath(input.rootDir, input.runId),
  )
  return lease !== null && lease !== "invalid" && lease.processId === process.pid
}

export function isCodevalancheAgentRunWorkerLeaseActive(input: {
  rootDir: string
  runId: string
  nowMs?: number
  isProcessAlive?: (pid: number) => boolean
  readProcessStartFingerprint?: (pid: number) => string | null
}): boolean {
  const liveness = readCodevalancheAgentRunWorkerLeaseLiveness(input)
  return liveness === "live" || liveness === "unknown"
}

export function removeCodevalancheAgentRunWorkerLeaseIfDead(input: {
  rootDir: string
  runId: string
  nowMs?: number
  isProcessAlive?: (pid: number) => boolean
  readProcessStartFingerprint?: (pid: number) => string | null
}): boolean {
  const leasePath = resolveCodevalancheAgentRunWorkerLeasePath(input.rootDir, input.runId)
  const probes = {
    nowMs: input.nowMs ?? Date.now(),
    isProcessAlive: input.isProcessAlive ?? isProcessAlive,
    readProcessStartFingerprint:
      input.readProcessStartFingerprint ?? readCanonicalProcessStartFingerprint,
  }
  return withWorkerLeaseLock(leasePath, () => {
    const observed = readCodevalancheAgentRunWorkerLease(leasePath)
    if (
      !observed
      || observed === "invalid"
      || classifyCodevalancheAgentRunWorkerLease(observed, probes) !== "dead"
    ) return false
    const confirmed = readCodevalancheAgentRunWorkerLease(leasePath)
    if (
      !confirmed
      || confirmed === "invalid"
      || confirmed.token !== observed.token
      || confirmed.runtimeInstanceId !== observed.runtimeInstanceId
      || confirmed.processStartFingerprint !== observed.processStartFingerprint
    ) return false
    removeFileDurablySync(leasePath)
    return true
  })
}

function classifyCodevalancheAgentRunWorkerLease(
  lease: CodevalancheAgentRunWorkerLeaseSnapshot | null | "invalid",
  probes: CodevalancheAgentRunWorkerLeaseLivenessProbes,
): "live" | "dead" | "missing" | "unknown" {
  if (lease === null) return "missing"
  if (lease === "invalid") return "unknown"
  if (Date.parse(lease.expiresAt) > probes.nowMs) return "live"
  let processAlive: boolean
  try {
    processAlive = probes.isProcessAlive(lease.processId)
  } catch {
    return "unknown"
  }
  if (!processAlive) return "dead"
  let observed: string | null
  try {
    observed = probes.readProcessStartFingerprint(lease.processId)
  } catch {
    return "unknown"
  }
  if (!isFingerprint(observed)) return "unknown"
  return observed === lease.processStartFingerprint ? "live" : "dead"
}

function defaultLivenessProbes(): CodevalancheAgentRunWorkerLeaseLivenessProbes {
  return {
    nowMs: Date.now(),
    isProcessAlive,
    readProcessStartFingerprint: readCanonicalProcessStartFingerprint,
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "EPERM") return true
    if (code === "ESRCH") return false
    throw error
  }
}

function readCodevalancheAgentRunWorkerLease(
  leasePath: string,
): CodevalancheAgentRunWorkerLeaseSnapshot | null | "invalid" {
  try {
    const parsed = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ leasePath, "utf8")) as unknown
    return isCodevalancheAgentRunWorkerLeaseSnapshot(parsed) ? parsed : "invalid"
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "invalid"
  }
}

export function isCodevalancheAgentRunWorkerLeaseSnapshot(value: unknown): value is CodevalancheAgentRunWorkerLeaseSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const lease = value as Record<string, unknown>
  const keys = [
    "v", "runId", "ownerId", "runtimeInstanceId", "processId", "processStartFingerprint",
    "token", "acquiredAt", "heartbeatAt", "expiresAt",
  ].sort()
  if (lease.processScope !== undefined) keys.push("processScope")
  keys.sort()
  const actual = Object.keys(lease).sort()
  return actual.length === keys.length
    && actual.every((key, index) => key === keys[index])
    && lease.v === 1
    && typeof lease.runId === "string" && /^[A-Za-z0-9_-]{1,160}$/u.test(lease.runId)
    && typeof lease.ownerId === "string" && lease.ownerId.length > 0
    && typeof lease.runtimeInstanceId === "string" && lease.runtimeInstanceId.length > 0
    && Number.isSafeInteger(lease.processId) && Number(lease.processId) > 0
    && (lease.processScope === undefined || lease.processScope === "shared_runtime" || lease.processScope === "exclusive_run")
    && isFingerprint(lease.processStartFingerprint)
    && typeof lease.token === "string" && /^[a-f0-9-]{36}$/u.test(lease.token)
    && isIso(lease.acquiredAt) && isIso(lease.heartbeatAt) && isIso(lease.expiresAt)
}

function withWorkerLeaseLock<T>(leasePath: string, fn: () => T): T {
  fs.mkdirSync(/*turbopackIgnore: true*/ path.dirname(leasePath), { recursive: true })
  return withCodevalancheFileLock({
    lockPath: `${leasePath}.lock`,
    onHeld: "run_worker_lease_lock_held",
    fn,
  })
}

function requireRunId(value: string): string {
  const normalized = value.trim()
  if (!/^[A-Za-z0-9_-]{1,160}$/u.test(normalized)) throw new Error("run_worker_lease_run_id_invalid")
  return normalized
}

function requireIdentity(value: string, label: string): string {
  const normalized = value.trim()
  if (!normalized || normalized.length > 200) throw new Error(`run_worker_lease_${label}_invalid`)
  return normalized
}

function isFingerprint(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value)
}

function isIso(value: unknown): value is string {
  if (typeof value !== "string") return false
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value
}

function addMs(iso: string, ms: number): string {
  return new Date(Date.parse(iso) + ms).toISOString()
}
