import { openScratchFileSync, renameWithTransientRetrySync } from "../../desktop/bridge/durable-file-io.mjs"
import fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import {
  ensureCodevalancheWorkspaceInternalMetadataDirectorySync,
  resolveCodevalancheWorkspaceInternalMetadataPath,
} from "../codevalanche/workspace/workspaceInternalMetadataPath.ts"
import { prepareContainedWriteUnderRootSync } from "../codevalanche/workspace/workspaceStoreFileTree.ts"
import { readCanonicalProcessStartFingerprint } from "../runtime/processStartIdentity.ts"
import { acquireCodevalancheFileLock, withCodevalancheFileLock } from "./codevalancheFileLock.ts"
import {
  closeCodevalancheDurableHandle,
  codevalancheDurableStepsWithoutFsync,
  runCodevalancheDurableStepsSync,
  type CodevalancheDurableSteps,
} from "./codevalancheAgentDurableSteps.ts"
import { writeAllToDescriptorSync } from "./codevalancheDescriptorWriteAll.ts"
export { validateCodevalancheRunLeaseGrantPayload } from "./codevalancheAgentRunLeaseGrantValidation.ts"
import type { CodevalancheRunLeaseGrant } from "./codevalancheAgentRunLeaseGrantValidation.ts"
export type { CodevalancheRunLeaseGrant } from "./codevalancheAgentRunLeaseGrantValidation.ts"
export {
  CODEVALANCHE_RUN_APPEND_LOCK_DEFAULT_TIMEOUT_MS,
  withCodevalancheFileLock,
} from "./codevalancheFileLock.ts"

export type CodevalancheRunLeaseSnapshot = {
  v: 1
  ownerId: string
  acquiredAt: string
  heartbeatAt: string
  expiresAt: string
  // Owner-liveness evidence. Optional because leases written by older builds
  // (and by callers that pass an opaque ownerId) carry neither: an owner that
  // cannot be probed is never treated as dead.
  ownerPid?: number
  ownerProcessStartFingerprint?: string
}
type LeaseFile = CodevalancheRunLeaseSnapshot

type LeaseOwnerIdentity = {
  ownerPid?: number
  ownerProcessStartFingerprint?: string
}

export type CodevalancheRunLeaseMutation = {
  grant: CodevalancheRunLeaseGrant
  previousLease: CodevalancheRunLeaseSnapshot | null
}

export type CodevalancheRunLeaseMutationContext = CodevalancheRunLeaseMutation & {
  commitLease: () => void
  restoreLease: () => void
  releaseLease: () => void
}

export const CODEVALANCHE_RUN_LEASE_DEFAULT_TTL_MS = 30_000
const codevalancheRunLeaseBootId = randomUUID()

export function createCodevalancheRunLeaseOwnerId(prefix = "codevalanche-run-driver"): string {
  return `${prefix}:pid-${process.pid}:boot-${codevalancheRunLeaseBootId}`
}

export function resolveCodevalancheRunLeasePath(rootDir: string, runId: string): string {
  return path.join(path.resolve(rootDir), "leases", `${encodeURIComponent(runId)}.lease.json`)
}

export function readCodevalancheRunLease(rootDir: string, runId: string): LeaseFile | null {
  return readLeaseFile(resolveCodevalancheRunLeasePath(rootDir, runId))
}

export function acquireCodevalancheRunLease(input: {
  rootDir: string
  runId: string
  ownerId?: string
  now?: () => string
  ttlMs?: number
  allowTakeover?: boolean
}): CodevalancheRunLeaseGrant {
  return acquireCodevalancheRunLeaseForMutation(input).grant
}

export function acquireCodevalancheRunLeaseForMutation(input: {
  rootDir: string
  runId: string
  ownerId?: string
  now?: () => string
  ttlMs?: number
  allowTakeover?: boolean
}): CodevalancheRunLeaseMutation {
  const ownerId = input.ownerId || createCodevalancheRunLeaseOwnerId()
  const leasePath = resolveCodevalancheRunLeasePath(input.rootDir, input.runId)
  const now = input.now?.() || new Date().toISOString()
  const ttlMs = input.ttlMs ?? CODEVALANCHE_RUN_LEASE_DEFAULT_TTL_MS
  fs.mkdirSync(/*turbopackIgnore: true*/ path.dirname(leasePath), { recursive: true })
  return withCodevalancheFileLock({
    lockPath: `${leasePath}.lock`,
    onHeld: "run_lease_held_lock_held",
    fn: () => {
      const previousLease = readLeaseFileForMutation(leasePath)
      const grant = mutateLeaseFile({
        leasePath,
        ownerId,
        now,
        ttlMs,
        heldCode: "run_lease_held",
        allowTakeover: input.allowTakeover,
        existing: previousLease,
      })
      return { grant, previousLease }
    },
  })
}

export function withCodevalancheRunLeaseMutation<T>(input: {
  rootDir: string
  runId: string
  ownerId: string
  now: string
  ttlMs?: number
  allowTakeover?: boolean
  fn: (context: CodevalancheRunLeaseMutationContext) => T
}): T {
  return runCodevalancheDurableStepsSync(withCodevalancheRunLeaseMutationSteps({
    ...input,
    fn: (steps) => codevalancheDurableStepsWithoutFsync(() => input.fn({
      grant: steps.grant,
      previousLease: steps.previousLease,
      commitLease: () => runCodevalancheDurableStepsSync(steps.commitLease()),
      restoreLease: () => runCodevalancheDurableStepsSync(steps.restoreLease()),
      releaseLease: steps.releaseLease,
    })),
  }))
}

/** The mutation context with the lease write's fsync yielded (codevalancheAgentDurableSteps.ts). */
export type CodevalancheRunLeaseMutationStepsContext = CodevalancheRunLeaseMutation & {
  commitLease: () => CodevalancheDurableSteps<void>
  restoreLease: () => CodevalancheDurableSteps<void>
  releaseLease: () => void
}

/**
 * `withCodevalancheRunLeaseMutation` as steps. The lease lock is taken before
 * the first step and released after the last, whichever driver runs them, so a
 * driver that waits between steps holds it for the whole mutation.
 */
export function* withCodevalancheRunLeaseMutationSteps<T>(input: {
  rootDir: string
  runId: string
  ownerId: string
  now: string
  ttlMs?: number
  allowTakeover?: boolean
  fn: (context: CodevalancheRunLeaseMutationStepsContext) => CodevalancheDurableSteps<T>
}): CodevalancheDurableSteps<T> {
  const leasePath = resolveCodevalancheRunLeasePath(input.rootDir, input.runId)
  fs.mkdirSync(/*turbopackIgnore: true*/ path.dirname(leasePath), { recursive: true })
  const releaseLeaseLock = acquireCodevalancheFileLock({
    lockPath: `${leasePath}.lock`,
    onHeld: "run_lease_held_lock_held",
  })
  try {
    const previousLease = readLeaseFileForMutation(leasePath)
    const planned = planLeaseMutation({
      leasePath,
      ownerId: input.ownerId,
      now: input.now,
      ttlMs: input.ttlMs ?? CODEVALANCHE_RUN_LEASE_DEFAULT_TTL_MS,
      heldCode: "run_lease_held",
      allowTakeover: input.allowTakeover,
      existing: previousLease,
    })
    let leaseCommitted = false
    const context: CodevalancheRunLeaseMutationStepsContext = {
      grant: planned.grant,
      previousLease,
      commitLease: function* () {
        if (leaseCommitted) throw new Error("run_lease_mutation_already_committed")
        yield* writeLeaseFileAtomicSteps(leasePath, planned.next)
        leaseCommitted = true
      },
      restoreLease: function* () {
        if (!leaseCommitted) return
        const current = readLeaseFile(leasePath)
        if (!current || !leaseMatchesGrant(current, planned.grant)) {
          throw new Error("run_lease_rollback_state_changed")
        }
        if (previousLease) yield* writeLeaseFileAtomicSteps(leasePath, previousLease)
        else fs.rmSync(/*turbopackIgnore: true*/ leasePath, { force: true })
        leaseCommitted = false
      },
      releaseLease: () => {
        if (!leaseCommitted) return
        const current = readLeaseFile(leasePath)
        if (!current || !leaseMatchesGrant(current, planned.grant)) {
          throw new Error("run_lease_release_state_changed")
        }
        fs.rmSync(/*turbopackIgnore: true*/ leasePath, { force: true })
        leaseCommitted = false
      },
    }
    return yield* input.fn(context)
  } finally {
    releaseLeaseLock()
  }
}

export function reconcileCodevalancheRunLeaseAfterDurableTransaction(input: {
  rootDir: string
  runId: string
  expectedGrant: CodevalancheRunLeaseGrant
  previousLease: CodevalancheRunLeaseSnapshot | null
  committed: boolean
  releaseOnCommit: boolean
}): void {
  const leasePath = resolveCodevalancheRunLeasePath(input.rootDir, input.runId)
  withCodevalancheFileLock({
    lockPath: `${leasePath}.lock`,
    onHeld: "run_lease_reconcile_lock_held",
    fn: () => {
      // Lot G — G2 (REL-08): an unreadable lease holds no claim, so recovery
      // writes the state the transaction itself proves instead of refusing the
      // whole journal: the committed grant (or nothing, for a terminal event)
      // when the append committed, the previous lease when it did not.
      if (readLeaseFileState(leasePath).kind === "unparsable") {
        quarantineUnparsableLeaseFile(leasePath)
        if (input.committed) {
          if (input.releaseOnCommit) fs.rmSync(/*turbopackIgnore: true*/ leasePath, { force: true })
          else writeLeaseFileAtomic(leasePath, leaseSnapshotFromGrant(input.expectedGrant))
        } else if (input.previousLease) {
          writeLeaseFileAtomic(leasePath, input.previousLease)
        } else {
          fs.rmSync(/*turbopackIgnore: true*/ leasePath, { force: true })
        }
        return
      }
      const current = readLeaseFile(leasePath)
      const isExpected = Boolean(current && leaseMatchesGrant(current, input.expectedGrant))
      const isPrevious = leaseSnapshotsEqual(current, input.previousLease)
      if (input.committed) {
        if (input.releaseOnCommit) {
          if (current && !isExpected && !isPrevious) throw new Error("run_lease_reconcile_state_changed")
          fs.rmSync(/*turbopackIgnore: true*/ leasePath, { force: true })
        } else if (!isExpected && isPrevious) {
          writeLeaseFileAtomic(leasePath, leaseSnapshotFromGrant(input.expectedGrant))
        } else if (!isExpected) {
          throw new Error("run_lease_reconcile_state_changed")
        }
        return
      }
      if (isExpected) {
        if (input.previousLease) writeLeaseFileAtomic(leasePath, input.previousLease)
        else fs.rmSync(/*turbopackIgnore: true*/ leasePath, { force: true })
      } else if (!isPrevious) {
        throw new Error("run_lease_reconcile_state_changed")
      }
    },
  })
}

export function createCodevalancheRunLeaseTakeoverGrant(input: {
  previousLease: CodevalancheRunLeaseSnapshot
  ownerId: string
  now: string
  ttlMs?: number
}): CodevalancheRunLeaseGrant {
  const next = buildLease(input.ownerId, input.now, input.ttlMs ?? CODEVALANCHE_RUN_LEASE_DEFAULT_TTL_MS)
  return toGrant(next, input.previousLease, "takeover")
}

export function codevalancheRunLeaseGrantMatchesPayload(payload: unknown, grant: CodevalancheRunLeaseGrant): boolean {
  if (!payload || typeof payload !== "object") return false
  const record = payload as Record<string, unknown>
  const expectedKeys = [
    "ownerId", "previousOwnerId", "acquiredAt", "heartbeatAt", "expiresAt",
    "previousHeartbeatAt", "previousExpiresAt", "reason",
  ].sort()
  const actualKeys = Object.keys(record).sort()
  return actualKeys.length === expectedKeys.length
    && actualKeys.every((key, index) => key === expectedKeys[index])
    && expectedKeys.every((key) => record[key] === grant[key as keyof CodevalancheRunLeaseGrant])
}

export function assertCodevalancheRunLeaseAdmission(input: {
  rootDir: string
  runId: string
  ownerId: string
  allowExpiredTakeover: boolean
  now: string
}): void {
  const lease = readCodevalancheRunLease(input.rootDir, input.runId)
  if (!lease || lease.ownerId === input.ownerId) return
  if (Date.parse(lease.expiresAt) > Date.parse(input.now)) {
    throw new Error(`run_lease_held:${lease.ownerId}:expires=${lease.expiresAt}`)
  }
  if (!input.allowExpiredTakeover) {
    throw new Error(`run_lease_expired_requires_takeover:${lease.ownerId}:${lease.expiresAt}`)
  }
}

export function renewCodevalancheRunLease(input: {
  rootDir: string
  runId: string
  ownerId: string
  now?: () => string
  ttlMs?: number
}): CodevalancheRunLeaseGrant {
  const leasePath = resolveCodevalancheRunLeasePath(input.rootDir, input.runId)
  return renewLeaseFile({
    leasePath,
    ownerId: input.ownerId,
    now: input.now,
    ttlMs: input.ttlMs,
    heldCode: "run_lease_held",
  })
}

export function releaseCodevalancheRunLease(input: {
  rootDir: string
  runId: string
  ownerId: string
}): void {
  releaseLeaseFile(resolveCodevalancheRunLeasePath(input.rootDir, input.runId), input.ownerId)
}

export function resolveCodevalancheWorkspaceLeasePath(workspaceRoot: string): string {
  return resolveCodevalancheWorkspaceInternalMetadataPath(workspaceRoot, "workspace.lease.json")
}

export function readCodevalancheWorkspaceFileLease(workspaceRoot: string): CodevalancheRunLeaseSnapshot | null {
  return readLeaseFile(resolveCodevalancheWorkspaceLeasePath(workspaceRoot))
}

export type CodevalancheLeaseOwnerLiveness = "live" | "dead" | "unknown"

/**
 * Decides whether an EXPIRED lease's owner is provably gone. "unknown" is the
 * default and it refuses a takeover: age is never evidence of death, and a
 * probe that cannot answer is never evidence either. Only two answers are
 * proof of death: the recorded pid is not running at all, or it is running as
 * a DIFFERENT process than the one that took the lease (recycled pid, proven
 * by the OS process-start fingerprint).
 */
export function classifyCodevalancheLeaseOwnerLiveness(input: {
  lease: CodevalancheRunLeaseSnapshot
  selfOwnerId?: string
  isProcessAlive?: (pid: number) => boolean
  readProcessStartFingerprint?: (pid: number) => string | null
}): CodevalancheLeaseOwnerLiveness {
  if (input.selfOwnerId && input.lease.ownerId === input.selfOwnerId) return "live"
  const pid = resolveLeaseOwnerPid(input.lease)
  if (pid === null) return "unknown"
  const isProcessAlive = input.isProcessAlive || isLeaseOwnerProcessAlive
  let alive: boolean
  try {
    alive = isProcessAlive(pid)
  } catch {
    return "unknown"
  }
  if (!alive) return "dead"
  const recordedFingerprint = input.lease.ownerProcessStartFingerprint
  if (!isLowercaseProcessStartFingerprint(recordedFingerprint)) return "unknown"
  const readProcessStartFingerprint = input.readProcessStartFingerprint || readCanonicalProcessStartFingerprint
  let observed: string | null
  try {
    observed = readProcessStartFingerprint(pid)
  } catch {
    return "unknown"
  }
  if (!isLowercaseProcessStartFingerprint(observed)) return "unknown"
  return observed === recordedFingerprint ? "live" : "dead"
}

export async function withCodevalancheWorkspaceFileLease<T>(input: {
  workspaceRoot: string
  ownerId?: string
  now?: () => string
  ttlMs?: number
  fn: () => Promise<T>
}): Promise<T> {
  const ownerId = input.ownerId || createCodevalancheRunLeaseOwnerId("codevalanche-workspace-mutation")
  ensureCodevalancheWorkspaceInternalMetadataDirectorySync(input.workspaceRoot)
  const leasePath = resolveCodevalancheWorkspaceLeasePath(input.workspaceRoot)
  const ttlMs = input.ttlMs ?? CODEVALANCHE_RUN_LEASE_DEFAULT_TTL_MS
  acquireWorkspaceLeaseWithProvenDeadTakeover({
    leasePath,
    ownerId,
    now: input.now,
    ttlMs,
  })
  // Renew under the SAME lock the acquisition used, so a mutation that runs
  // longer than its TTL never silently lapses while it is still writing. A
  // lapsed live mutation is what let a newcomer see "expired" for an owner
  // that had not finished.
  let heartbeatFailure: unknown = null
  const heartbeat = setInterval(() => {
    try {
      renewLeaseFile({
        leasePath,
        ownerId,
        now: input.now,
        ttlMs,
        heldCode: "workspace_lease_held",
      })
    } catch (error) {
      heartbeatFailure = error
      clearInterval(heartbeat)
    }
  }, resolveLeaseHeartbeatIntervalMs(ttlMs))
  heartbeat.unref?.()
  try {
    const result = await input.fn()
    if (heartbeatFailure) {
      throw new Error("workspace_lease_heartbeat_lost", { cause: heartbeatFailure })
    }
    return result
  } finally {
    clearInterval(heartbeat)
    releaseLeaseFile(leasePath, ownerId)
  }
}

function resolveLeaseHeartbeatIntervalMs(ttlMs: number): number {
  // A third of the TTL leaves room for two missed beats before expiry. The
  // floor keeps a pathologically small TTL from busy-looping on the file lock.
  return Math.max(20, Math.floor((Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : CODEVALANCHE_RUN_LEASE_DEFAULT_TTL_MS) / 3))
}

function acquireWorkspaceLeaseWithProvenDeadTakeover(input: {
  leasePath: string
  ownerId: string
  now?: () => string
  ttlMs: number
}): CodevalancheRunLeaseGrant {
  const identity = resolveSelfLeaseOwnerIdentity()
  try {
    return acquireLeaseFile({
      leasePath: input.leasePath,
      ownerId: input.ownerId,
      now: input.now,
      ttlMs: input.ttlMs,
      heldCode: "workspace_lease_held",
      identity,
    })
  } catch (error) {
    if (!isExpiredLeaseTakeoverRefusal(error)) throw error
    // Probe the owner OUTSIDE the lock (it can spawn an OS query), then demand
    // that the very snapshot proved dead is still the one on disk when the
    // takeover is written. Anything else - including a lease that merely looks
    // old - keeps the original refusal.
    const observed = readLeaseFile(input.leasePath)
    if (!observed) throw error
    if (classifyCodevalancheLeaseOwnerLiveness({ lease: observed, selfOwnerId: input.ownerId }) !== "dead") {
      throw error
    }
    return acquireLeaseFile({
      leasePath: input.leasePath,
      ownerId: input.ownerId,
      now: input.now,
      ttlMs: input.ttlMs,
      heldCode: "workspace_lease_held",
      identity,
      allowTakeover: true,
      expectedTakeoverSnapshot: observed,
    })
  }
}

function isExpiredLeaseTakeoverRefusal(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("run_lease_expired_requires_takeover:")
}

let selfLeaseOwnerIdentity: LeaseOwnerIdentity | undefined

function resolveSelfLeaseOwnerIdentity(): LeaseOwnerIdentity {
  if (selfLeaseOwnerIdentity) return selfLeaseOwnerIdentity
  let fingerprint: string | null = null
  try {
    fingerprint = readCanonicalProcessStartFingerprint(process.pid)
  } catch {
    fingerprint = null
  }
  selfLeaseOwnerIdentity = {
    ownerPid: process.pid,
    ...(isLowercaseProcessStartFingerprint(fingerprint) ? { ownerProcessStartFingerprint: fingerprint } : {}),
  }
  return selfLeaseOwnerIdentity
}

function resolveLeaseOwnerPid(lease: CodevalancheRunLeaseSnapshot): number | null {
  if (Number.isSafeInteger(lease.ownerPid) && (lease.ownerPid as number) > 0) return lease.ownerPid as number
  // createCodevalancheRunLeaseOwnerId encodes the pid, so records written
  // before ownerPid existed remain probeable.
  const encoded = /:pid-(\d{1,12}):/u.exec(lease.ownerId)
  if (!encoded) return null
  const pid = Number(encoded[1])
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null
}

function isLeaseOwnerProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as { code?: unknown })?.code
    if (code === "EPERM") return true
    if (code === "ESRCH") return false
    throw error
  }
}

function isLowercaseProcessStartFingerprint(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value)
}

function acquireLeaseFile(input: {
  leasePath: string
  ownerId: string
  now?: () => string
  ttlMs?: number
  heldCode: string
  allowTakeover?: boolean
  expectedTakeoverSnapshot?: LeaseFile | null
  identity?: LeaseOwnerIdentity
}): CodevalancheRunLeaseGrant {
  const now = input.now?.() || new Date().toISOString()
  const ttlMs = input.ttlMs ?? CODEVALANCHE_RUN_LEASE_DEFAULT_TTL_MS
  fs.mkdirSync(/*turbopackIgnore: true*/ path.dirname(input.leasePath), { recursive: true })
  return withCodevalancheFileLock({
    lockPath: `${input.leasePath}.lock`,
    onHeld: `${input.heldCode}_lock_held`,
    fn: () => mutateLeaseFile({
      ...input,
      now,
      ttlMs,
      existing: readLeaseFileForMutation(input.leasePath),
    }),
  })
}

function mutateLeaseFile(input: {
  leasePath: string
  ownerId: string
  now: string
  ttlMs: number
  heldCode: string
  allowTakeover?: boolean
  expectedTakeoverSnapshot?: LeaseFile | null
  identity?: LeaseOwnerIdentity
  existing: LeaseFile | null
}): CodevalancheRunLeaseGrant {
  const planned = planLeaseMutation(input)
  writeLeaseFileAtomic(input.leasePath, planned.next)
  return planned.grant
}

function planLeaseMutation(input: {
  leasePath: string
  ownerId: string
  now: string
  ttlMs: number
  heldCode: string
  allowTakeover?: boolean
  expectedTakeoverSnapshot?: LeaseFile | null
  identity?: LeaseOwnerIdentity
  existing: LeaseFile | null
}): { next: LeaseFile; grant: CodevalancheRunLeaseGrant } {
  const existing = input.existing
  if (!existing) {
    const next = buildLease(input.ownerId, input.now, input.ttlMs, input.identity)
    return { next, grant: toGrant(next, null, "acquired") }
  }
  if (existing.ownerId === input.ownerId) {
    const next = {
      ...existing,
      ...(input.identity ?? {}),
      heartbeatAt: input.now,
      expiresAt: addMsIso(input.now, input.ttlMs),
    }
    return { next, grant: toGrant(next, existing, "renewed") }
  }
  if (!isExpired(existing, input.now)) {
    throw new Error(`${input.heldCode}:${existing.ownerId}:expires=${existing.expiresAt}`)
  }
  if (!input.allowTakeover) {
    throw new Error(`run_lease_expired_requires_takeover:${existing.ownerId}:${existing.expiresAt}`)
  }
  // A caller that proved a specific owner dead may only take over THAT exact
  // record. If the lease moved between the proof and the lock, the proof is
  // void and the refusal stands.
  if (input.expectedTakeoverSnapshot !== undefined &&
    !leaseSnapshotsEqual(existing, input.expectedTakeoverSnapshot)) {
    throw new Error(`run_lease_expired_requires_takeover:${existing.ownerId}:${existing.expiresAt}`)
  }
  const next = buildLease(input.ownerId, input.now, input.ttlMs, input.identity)
  return { next, grant: toGrant(next, existing, "takeover") }
}

function renewLeaseFile(input: {
  leasePath: string
  ownerId: string
  now?: () => string
  ttlMs?: number
  heldCode: string
}): CodevalancheRunLeaseGrant {
  const now = input.now?.() || new Date().toISOString()
  const ttlMs = input.ttlMs ?? CODEVALANCHE_RUN_LEASE_DEFAULT_TTL_MS
  return withCodevalancheFileLock({
    lockPath: `${input.leasePath}.lock`,
    onHeld: `${input.heldCode}_lock_held`,
    fn: () => {
      const existing = readLeaseFileForMutation(input.leasePath)
      if (!existing || existing.ownerId !== input.ownerId) {
        const owner = existing?.ownerId || "none"
        throw new Error(`${input.heldCode}:${owner}:expires=${existing?.expiresAt || "none"}`)
      }
      const next = { ...existing, heartbeatAt: now, expiresAt: addMsIso(now, ttlMs) }
      writeLeaseFileAtomic(input.leasePath, next)
      return toGrant(next, existing, "renewed")
    },
  })
}

function releaseLeaseFile(leasePath: string, ownerId: string): void {
  withCodevalancheFileLock({
    lockPath: `${leasePath}.lock`,
    onHeld: "codevalanche_lease_release_lock_held",
    fn: () => {
      const existing = readLeaseFileForMutation(leasePath)
      if (existing?.ownerId === ownerId) fs.rmSync(/*turbopackIgnore: true*/ leasePath, { force: true })
    },
  })
}

/**
 * Lot G — G2 (REL-08): what a lease file says, including "nothing readable".
 *
 * A lease that does not parse (a power cut can leave the right size and only
 * zero bytes) carries no ownership claim: it is treated as expired with an
 * unknown owner, so no reader throws on it and no append is refused because of
 * it. A mutation that holds the lease lock moves it aside first
 * (`readLeaseFileForMutation`), so its bytes survive for diagnosis.
 */
type LeaseFileState =
  | { kind: "absent" }
  | { kind: "unparsable" }
  | { kind: "valid"; lease: LeaseFile | null }

function readLeaseFile(leasePath: string): LeaseFile | null {
  const state = readLeaseFileState(leasePath)
  return state.kind === "valid" ? state.lease : null
}

/** Call only while holding `${leasePath}.lock`. */
function readLeaseFileForMutation(leasePath: string): LeaseFile | null {
  const state = readLeaseFileState(leasePath)
  if (state.kind === "unparsable") quarantineUnparsableLeaseFile(leasePath)
  return state.kind === "valid" ? state.lease : null
}

function readLeaseFileState(leasePath: string): LeaseFileState {
  let value: unknown
  try {
    value = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ leasePath, "utf8"))
  } catch (error) {
    if (error instanceof SyntaxError) return { kind: "unparsable" }
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" }
    throw error
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { kind: "unparsable" }
  return { kind: "valid", lease: normalizeLeaseFile(value as Partial<LeaseFile>) }
}

/**
 * Best effort: a quarantine that cannot be renamed is still replaced by the
 * lease write that follows, so a failure here never fails the mutation.
 */
function quarantineUnparsableLeaseFile(leasePath: string): void {
  try {
    const quarantinePath = prepareContainedWriteUnderRootSync({
      containmentRoot: path.dirname(leasePath),
      filePath: `${leasePath}.corrupt.${Date.now()}.${randomUUID()}`,
      refusalLabel: "Codevalanche run lease quarantine",
      createParentDirectory: false,
    })
    renameLeaseFileWithRetry(leasePath, quarantinePath)
  } catch {
    // The unreadable lease holds no claim either way.
  }
}

function normalizeLeaseFile(parsed: Partial<LeaseFile>): LeaseFile | null {
  if (parsed.v !== 1 || !isNonEmptyString(parsed.ownerId)) return null
  return {
    v: 1,
    ownerId: parsed.ownerId,
    acquiredAt: String(parsed.acquiredAt || ""),
    heartbeatAt: String(parsed.heartbeatAt || ""),
    expiresAt: String(parsed.expiresAt || ""),
    ...(Number.isSafeInteger(parsed.ownerPid) && (parsed.ownerPid as number) > 0
      ? { ownerPid: parsed.ownerPid as number }
      : {}),
    ...(isLowercaseProcessStartFingerprint(parsed.ownerProcessStartFingerprint)
      ? { ownerProcessStartFingerprint: parsed.ownerProcessStartFingerprint }
      : {}),
  }
}

function writeLeaseFileAtomic(leasePath: string, lease: LeaseFile): void {
  runCodevalancheDurableStepsSync(writeLeaseFileAtomicSteps(leasePath, lease))
}

function* writeLeaseFileAtomicSteps(leasePath: string, lease: LeaseFile): CodevalancheDurableSteps<void> {
  fs.mkdirSync(/*turbopackIgnore: true*/ path.dirname(leasePath), { recursive: true })
  const tempPath = `${leasePath}.${process.pid}.${randomUUID()}.tmp`
  // Re-check containment immediately before each side effect: the lease root
  // is resolved once and held across the process lifetime, so the temp write
  // and the rename each get their own last-instant physical walk.
  const containedTempPath = prepareContainedWriteUnderRootSync({
    containmentRoot: path.dirname(leasePath),
    filePath: tempPath,
    refusalLabel: "Codevalanche run lease temp file",
    createParentDirectory: false,
  })
  try {
    // Lot G — G2 (REL-08): the bytes reach the disk before the rename can
    // publish them; a power cut can no longer leave a zero-filled lease.
    const descriptor = openScratchFileSync(/*turbopackIgnore: true*/ containedTempPath, "wx")
    try {
      writeAllToDescriptorSync(descriptor, `${JSON.stringify(lease, null, 2)}\n`)
      yield { fsync: descriptor }
    } finally {
      closeCodevalancheDurableHandle(descriptor)
    }
    const containedLeasePath = prepareContainedWriteUnderRootSync({
      containmentRoot: path.dirname(leasePath),
      filePath: leasePath,
      refusalLabel: "Codevalanche run lease",
      createParentDirectory: false,
    })
    renameLeaseFileWithRetry(containedTempPath, containedLeasePath)
  } finally {
    try { fs.rmSync(/*turbopackIgnore: true*/ tempPath, { force: true }) } catch { /* preserve the authoritative write error */ }
  }
}

function renameLeaseFileWithRetry(source: string, target: string): void {
  renameWithTransientRetrySync(source, target)
}

function buildLease(
  ownerId: string,
  now: string,
  ttlMs: number,
  identity?: LeaseOwnerIdentity,
): LeaseFile {
  return {
    v: 1,
    ownerId,
    acquiredAt: now,
    heartbeatAt: now,
    expiresAt: addMsIso(now, ttlMs),
    ...(identity ?? {}),
  }
}

function toGrant(
  lease: LeaseFile,
  previous: LeaseFile | null,
  reason: CodevalancheRunLeaseGrant["reason"],
): CodevalancheRunLeaseGrant {
  return {
    ownerId: lease.ownerId,
    previousOwnerId: previous?.ownerId || null,
    acquiredAt: lease.acquiredAt,
    heartbeatAt: lease.heartbeatAt,
    expiresAt: lease.expiresAt,
    previousHeartbeatAt: previous?.heartbeatAt || null,
    previousExpiresAt: previous?.expiresAt || null,
    reason,
  }
}

function leaseMatchesGrant(lease: LeaseFile, grant: CodevalancheRunLeaseGrant): boolean {
  return lease.ownerId === grant.ownerId
    && lease.acquiredAt === grant.acquiredAt
    && lease.heartbeatAt === grant.heartbeatAt
    && lease.expiresAt === grant.expiresAt
}

function leaseSnapshotsEqual(left: LeaseFile | null, right: CodevalancheRunLeaseSnapshot | null): boolean {
  if (!left || !right) return left === right
  return left.v === right.v
    && left.ownerId === right.ownerId
    && left.acquiredAt === right.acquiredAt
    && left.heartbeatAt === right.heartbeatAt
    && left.expiresAt === right.expiresAt
    && (left.ownerPid ?? null) === (right.ownerPid ?? null)
    && (left.ownerProcessStartFingerprint ?? null) === (right.ownerProcessStartFingerprint ?? null)
}

function leaseSnapshotFromGrant(grant: CodevalancheRunLeaseGrant): CodevalancheRunLeaseSnapshot {
  return {
    v: 1,
    ownerId: grant.ownerId,
    acquiredAt: grant.acquiredAt,
    heartbeatAt: grant.heartbeatAt,
    expiresAt: grant.expiresAt,
  }
}

function isExpired(lease: LeaseFile, now: string): boolean {
  return Date.parse(lease.expiresAt) <= Date.parse(now)
}

function addMsIso(now: string, ttlMs: number): string {
  return new Date(Date.parse(now) + ttlMs).toISOString()
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}
