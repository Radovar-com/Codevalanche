import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { setTimeout as waitBeforeNextFileLockAttempt } from "node:timers/promises"
import { createExclusiveHandleSync } from "../../desktop/bridge/durable-file-io.mjs"
import { writeAllToDescriptorSync } from "./codevalancheDescriptorWriteAll.ts"

import {
  readCanonicalProcessStartFingerprint,
  readCanonicalProcessStartTimeMs,
  readCanonicalProcessStartTimeMsAsync,
} from "../runtime/processStartIdentity.ts"

export const CODEVALANCHE_RUN_APPEND_LOCK_DEFAULT_TIMEOUT_MS = 2_000

/**
 * Ceiling on a size-scaled idle wait. With progressPath, an observed committed
 * head change restarts that wait; an unchanged holder still times out.
 */
export const CODEVALANCHE_RUN_APPEND_LOCK_MAX_TIMEOUT_MS = 60_000

/**
 * Expected signed-journal walk rate. A measured 403 MB walk took 2.2-4.3 s
 * (94-183 MB/s); 64 MiB/s leaves cold-cache headroom. Size scales the wait,
 * never the stale-owner verdict: only liveness can permit taking over a lock.
 */
const CODEVALANCHE_FILE_LOCK_SCALED_BYTES_PER_SECOND = 64 * 1024 * 1024

/**
 * A lock that was HELD by someone else until the wait ran out.
 *
 * This is a contention outcome, not a verdict on the bytes the lock protects.
 * Callers that classify failures must be able to tell the two apart without
 * parsing a message, so the marker travels on the error itself.
 */
export type CodevalancheFileLockHeldError = Error & {
  readonly codevalancheFileLockHeld: true
  readonly heldCode: string
  readonly lockPath: string
}

/**
 * True when `error` says "somebody else had the lock", and nothing else.
 *
 * A caller MUST NOT read this as a statement about the protected data: a lock
 * timeout is a statement about a peer's schedule. The marker property is the
 * authority; the message pattern is the fallback for an error that crossed a
 * process boundary and was rebuilt from its text.
 */
export function isCodevalancheFileLockHeldError(error: unknown): error is CodevalancheFileLockHeldError {
  if (!(error instanceof Error)) return false
  if ((error as Partial<CodevalancheFileLockHeldError>).codevalancheFileLockHeld === true) return true
  return /^[a-z0-9_]+_lock_held:/.test(error.message)
}

/**
 * The wait a caller should grant when the holder's work is proportional to the
 * given files -- the signed log's `events.jsonl` and `events.audit.jsonl`.
 *
 * Missing or unreadable files contribute nothing, which lands on the flat
 * default: the same behaviour as before this scaling existed.
 */
export function resolveCodevalancheFileLockTimeoutMsForFiles(
  filePaths: readonly string[],
  baseTimeoutMs: number = CODEVALANCHE_RUN_APPEND_LOCK_DEFAULT_TIMEOUT_MS,
): number {
  let bytes = 0
  for (const filePath of filePaths) {
    try {
      bytes += fs.statSync(/*turbopackIgnore: true*/ filePath).size
    } catch {
      // A file that is not there yet is zero work under the lock.
    }
  }
  return resolveCodevalancheFileLockTimeoutMsForBytes(bytes, baseTimeoutMs)
}

/** The arithmetic behind `resolveCodevalancheFileLockTimeoutMsForFiles`. */
export function resolveCodevalancheFileLockTimeoutMsForBytes(
  bytes: number,
  baseTimeoutMs: number = CODEVALANCHE_RUN_APPEND_LOCK_DEFAULT_TIMEOUT_MS,
): number {
  const walkable = Number.isFinite(bytes) && bytes > 0 ? bytes : 0
  const scaled = baseTimeoutMs + Math.ceil((walkable / CODEVALANCHE_FILE_LOCK_SCALED_BYTES_PER_SECOND) * 1_000)
  return Math.min(Math.max(scaled, baseTimeoutMs), CODEVALANCHE_RUN_APPEND_LOCK_MAX_TIMEOUT_MS)
}

export function withCodevalancheFileLock<T>(input: {
  lockPath: string
  timeoutMs?: number
  staleMs?: number
  /** False leaves every existing lock untouched; callers may prefer skipped work over unsafe recovery. */
  recoverStale?: boolean
  onHeld?: string
  /** A committed head changing means peers are still making durable progress. */
  progressPath?: string
  fn: () => T
}): T {
  const release = acquireCodevalancheFileLock(input)
  try {
    return input.fn()
  } finally {
    release()
  }
}

/**
 * The same synchronous acquisition, handing back its release instead of
 * scoping it to a callback: for a holder whose protected work is a sequence of
 * steps that may wait between them (the durable append's fsyncs). The caller
 * owns calling the release exactly once, in a `finally`.
 */
export function acquireCodevalancheFileLock(input: {
  lockPath: string
  timeoutMs?: number
  staleMs?: number
  recoverStale?: boolean
  onHeld?: string
  /** Append queues wait while peers commit; an unchanged holder still times out. */
  progressPath?: string
}): () => void {
  return acquireFileLock({
    lockPath: input.lockPath,
    timeoutMs: input.timeoutMs ?? CODEVALANCHE_RUN_APPEND_LOCK_DEFAULT_TIMEOUT_MS,
    staleMs: input.staleMs ?? 30_000,
    recoverStale: input.recoverStale !== false,
    heldCode: input.onHeld || "codevalanche_file_lock_held",
    mayQueryProcessGeneration: true,
    progressPath: input.progressPath,
  })
}

/**
 * SAME-PROCESS WORK QUEUED BEHIND A LOCK, FINISHED BEFORE A SYNCHRONOUS TAKER.
 *
 * Until the durable log's streamed appends, every holder in this process held
 * its locks inside one synchronous call. A streamed append holds
 * `events.append.lock` and its run's lease lock while its fsyncs run off the
 * event loop, and more chunks may be queued behind it. A synchronous taker of
 * a journal lock would otherwise freeze the very thread that holder needs (it
 * could only time out), or slip in ahead of chunks appended before it. So
 * before its first attempt a synchronous taker hands the lock's path to the
 * registered settler, which finishes -- on this thread, with the same steps --
 * every queued append whose journal holds that lock. The taker then sees what
 * it saw when every append was synchronous. Locks of other processes are
 * waited for exactly as before.
 */
const SAME_PROCESS_SETTLER = Symbol.for("codevalanche.fileLock.sameProcessSettler.v1")
type FileLockProcessScope = typeof globalThis & { [SAME_PROCESS_SETTLER]?: (lockPath: string) => void }

export function setCodevalancheFileLockSameProcessSettler(settle: (lockPath: string) => void): void {
  (globalThis as FileLockProcessScope)[SAME_PROCESS_SETTLER] = settle
}

export function settleCodevalancheFileLockSameProcessWork(lockPath: string): void {
  try {
    (globalThis as FileLockProcessScope)[SAME_PROCESS_SETTLER]?.(lockPath)
  } catch {
    // A queued append's failure is recorded for its own run; this taker proceeds as before.
  }
}

/**
 * The wait an asynchronous caller serves between two attempts at the same lock.
 *
 * WHY THIS IS NOT A SPIN ANY MORE. The waiting was `Atomics.wait` in 20 ms
 * steps, which freezes the whole thread: no timer, no socket, no continuation
 * of anything else this process had in flight. On a 1.3 GiB journal the
 * size-scaled patience is ~21 s (60 s at the ceiling), so one contended append
 * could stop the sidecar from answering ANY request for that long, including
 * the requests that were only reading. Every Next route handler is already
 * async, so for them the freeze bought nothing.
 *
 * It also removed the one thing that could end the wait. A waiter that blocks
 * the thread cannot let the HOLDER's own continuation run when the holder is a
 * promise in this same process, so a same-process overlap could only ever end
 * in a timeout -- the async path had to be serialized by hand upstream to stay
 * out of that trap (see `lib/observability/auditSinks.ts`). Awaiting a timer
 * lets the holder finish and release, and the next attempt then wins.
 */
export async function withCodevalancheFileLockAsync<T>(input: {
  lockPath: string
  timeoutMs?: number
  staleMs?: number
  /** Same conservative opt-out as the synchronous lock. Default behavior is unchanged. */
  recoverStale?: boolean
  onHeld?: string
  fn: () => Promise<T>
}): Promise<T> {
  const release = await acquireFileLockAsync({
    lockPath: input.lockPath,
    timeoutMs: input.timeoutMs ?? CODEVALANCHE_RUN_APPEND_LOCK_DEFAULT_TIMEOUT_MS,
    staleMs: input.staleMs ?? 30_000,
    recoverStale: input.recoverStale !== false,
    heldCode: input.onHeld || "codevalanche_file_lock_held",
    mayQueryProcessGeneration: false,
  })
  try {
    return await input.fn()
  } finally {
    release()
  }
}

/**
 * One acquisition whose attempts the caller schedules itself (13 Oct 2026).
 *
 * The streamed journal appends wait for `events.append.lock` from a timer, as
 * the async waiter does, but they must keep their FIFO slot between attempts
 * rather than await a promise. Each `attempt()` is the same single try both
 * waiters loop over -- same token, same stale-owner recovery, same deadline:
 * the release when it won, `null` while the lock is held, the held error past
 * the deadline. Never blocks; never runs the in-line OS query.
 */
export function beginCodevalancheFileLockAttempts(input: {
  lockPath: string
  timeoutMs: number
  staleMs?: number
  onHeld?: string
}): { attempt(): (() => void) | null } {
  const acquisition = beginFileLockAcquisition({
    lockPath: input.lockPath,
    timeoutMs: input.timeoutMs,
    staleMs: input.staleMs ?? 30_000,
    recoverStale: true,
    heldCode: input.onHeld || "codevalanche_file_lock_held",
    mayQueryProcessGeneration: false,
  })
  return { attempt: () => attemptFileLockAcquisition(acquisition) }
}

/** How long either waiter pauses before it asks for the same lock file again. */
export const CODEVALANCHE_FILE_LOCK_ATTEMPT_INTERVAL_MS = 20

/**
 * Read only: a service-wide writer fence must not be bypassed by another process.
 *
 * M3 (15 Oct 2026): "abandoned" is a lock whose recorded owner is provably no
 * longer running -- a dead pid, or this pid in another process generation, or
 * (once the OS answered, without blocking this thread) a live pid that started
 * at a different time. The writer client SIGKILLs its child on timeout or a
 * send failure, so the child never releases the file; reading that leftover as
 * "foreign" refused every later synchronous append until a new writer happened
 * to recover the lock. The liveness rule is the one stale-lock recovery already
 * uses (`isLockHolderAlive`), so the fence and the recovery cannot disagree
 * about who owns the lock. An owner that cannot be proven gone stays "foreign".
 */
export function readCodevalancheFileLockProcessOwnership(lockPath: string): "missing" | "current" | "foreign" | "abandoned" | "unknown" {
  let fd: number | undefined
  try {
    fd = fs.openSync(lockPath, "r")
    const bytes = Buffer.alloc(4097)
    const length = fs.readSync(fd, bytes, 0, bytes.length, 0)
    if (length === 0 || length > 4096) return "unknown"
    const token = bytes.subarray(0, length).toString("utf8").trim()
    if (!/^[1-9][0-9]*:[0-9]+:/u.test(token)) return "unknown"
    if (token.startsWith(`${process.pid}:`) && token.endsWith(`:${SELF_LOCK_OWNER_GENERATION}`)) return "current"
    const [pidText, , , generation] = token.split(":")
    // Bounded: one entry per holder token seen; a cleared entry is only asked again.
    if (writerFenceHolderGenerations.size > 64) writerFenceHolderGenerations.clear()
    const alive = isLockHolderAlive({ holderGenerations: writerFenceHolderGenerations, mayQueryProcessGeneration: false }, token, Number(pidText), generation)
    return alive ? "foreign" : "abandoned"
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unknown"
  } finally { if (fd !== undefined) fs.closeSync(fd) }
}

/** What each writer-fence holder token's generation was found to be (see `isLockHolderAlive`). */
const writerFenceHolderGenerations = new Map<string, boolean>()

type CodevalancheFileLockAcquisition = {
  readonly lockPath: string
  readonly timeoutMs: number
  readonly staleMs: number
  readonly recoverStale: boolean
  readonly heldCode: string
  readonly startedAt: number
  readonly progressPath?: string
  progressAt: number
  progressIdentity: string | null
  readonly token: string
  /**
   * Lot G — G2 (REL-07): what each holder token's generation was found to be,
   * so a contended wait costs ONE OS query per holder token, not one per 20 ms
   * try. A map, not one slot: a takeover claim's token is judged too (P1).
   */
  readonly holderGenerations: Map<string, boolean>
  /**
   * Only a SYNCHRONOUS waiter may run the OS query in line: it already holds
   * the thread. An async waiter must never freeze the loop, so it asks the same
   * OS source without blocking and keeps the pid-only answer until it replies.
   */
  readonly mayQueryProcessGeneration: boolean
}

/**
 * The state one acquisition carries across its attempts.
 *
 * Both waiters start here and both then loop over the SAME attempt function, so
 * the token, the stale-owner recovery and the deadline are one implementation
 * with one behaviour. Two copies of this would be two opinions about who owns
 * the lock, and the copy a caller did not use would be the one that was wrong.
 */
function beginFileLockAcquisition(input: {
  lockPath: string
  timeoutMs: number
  staleMs: number
  recoverStale: boolean
  heldCode: string
  mayQueryProcessGeneration: boolean
  progressPath?: string
}): CodevalancheFileLockAcquisition {
  fs.mkdirSync(/*turbopackIgnore: true*/ path.dirname(input.lockPath), { recursive: true })
  const startedAt = Date.now()
  // Lot G — G2 (REL-07 follow-up): this process's generation is its own start,
  // which it knows without asking the OS (no PowerShell or helper launch).
  return {
    ...input,
    startedAt,
    progressAt: startedAt,
    progressIdentity: null,
    token: `${process.pid}:${startedAt}:${randomUUID()}:${SELF_LOCK_OWNER_GENERATION}`,
    holderGenerations: new Map(),
  }
}

/**
 * ONE attempt at the lock file.
 *
 * Returns the release when this acquisition won it, and `null` when the caller
 * must wait and ask again. A lock still held past the deadline throws the held
 * error; anything that is not contention is re-thrown untouched.
 */
function attemptFileLockAcquisition(acquisition: CodevalancheFileLockAcquisition): (() => void) | null {
  try {
    const handle = createExclusiveHandleSync(/*turbopackIgnore: true*/ acquisition.lockPath)
    writeAllToDescriptorSync(handle, `${acquisition.token}\n`)
    fs.closeSync(handle)
    return () => removeOwnedFileLock(acquisition.lockPath, acquisition.token)
  } catch (caught) {
    const error = caught as NodeJS.ErrnoException
    if (!isCodevalancheFileLockContentionError(error)) throw error
    if (error.code === "EEXIST") {
      const pending = releasedOwnFileLocks.get(acquisition.lockPath)
      if (pending) removeOwnedFileLock(acquisition.lockPath, pending)
    }
    if (error.code === "EEXIST" && acquisition.recoverStale) {
      maybeRemoveStaleLock(acquisition)
    }
    if (acquisition.progressPath && error.code === "EEXIST") {
      try {
        const info = fs.lstatSync(/*turbopackIgnore: true*/ acquisition.progressPath, { bigint: true })
        if (info.isFile() && !info.isSymbolicLink()) {
          const identity = `${info.dev}:${info.ino}:${info.mtimeNs}:${info.size}`
          if (acquisition.progressIdentity !== null && identity !== acquisition.progressIdentity) acquisition.progressAt = Date.now()
          acquisition.progressIdentity = identity
        }
      } catch { /* The holder released it; the next attempt can acquire it. */ }
    }
    if (Date.now() - (acquisition.progressPath ? acquisition.progressAt : acquisition.startedAt) >= acquisition.timeoutMs) {
      throw buildCodevalancheFileLockHeldError(acquisition.heldCode, acquisition.lockPath)
    }
    return null
  }
}

/**
 * The waiter for callers that are synchronous all the way down.
 *
 * It still freezes the thread between attempts, and that is deliberate: a
 * synchronous caller has no continuation to yield to, so a timer it can never
 * await would simply never fire. `withCodevalancheFileLockAsync` is the variant
 * for everything reached from a route handler.
 */
function acquireFileLock(input: {
  lockPath: string
  timeoutMs: number
  staleMs: number
  recoverStale: boolean
  heldCode: string
  mayQueryProcessGeneration: boolean
  progressPath?: string
}): () => void {
  settleCodevalancheFileLockSameProcessWork(input.lockPath)
  const acquisition = beginFileLockAcquisition(input)
  while (true) {
    const release = attemptFileLockAcquisition(acquisition)
    if (release) return release
    sleepSync(CODEVALANCHE_FILE_LOCK_ATTEMPT_INTERVAL_MS)
  }
}

/** Same protocol, same deadline, same stale-owner rules -- served from a timer. */
async function acquireFileLockAsync(input: {
  lockPath: string
  timeoutMs: number
  staleMs: number
  recoverStale: boolean
  heldCode: string
  mayQueryProcessGeneration: boolean
}): Promise<() => void> {
  const acquisition = beginFileLockAcquisition(input)
  while (true) {
    const release = attemptFileLockAcquisition(acquisition)
    if (release) return release
    await waitBeforeNextFileLockAttempt(CODEVALANCHE_FILE_LOCK_ATTEMPT_INTERVAL_MS)
  }
}

/**
 * The message is unchanged -- existing callers match on it -- and the marker
 * properties are added so classification does not have to.
 */
function buildCodevalancheFileLockHeldError(heldCode: string, lockPath: string): CodevalancheFileLockHeldError {
  const error = new Error(`${heldCode}:${lockPath}`) as Error & {
    codevalancheFileLockHeld: true
    heldCode: string
    lockPath: string
  }
  error.codevalancheFileLockHeld = true
  error.heldCode = heldCode
  error.lockPath = lockPath
  return error
}

export function isCodevalancheFileLockContentionError(
  error: Pick<NodeJS.ErrnoException, "code">,
  platform: NodeJS.Platform = process.platform,
) {
  if (error.code === "EEXIST") return true
  // Windows can briefly report access errors while another process creates,
  // closes, scans, or removes the same lock file. Retry those bounded by the
  // normal lock timeout; other platforms keep surfacing permission failures.
  return platform === "win32" && ["EACCES", "EBUSY", "EPERM"].includes(error.code || "")
}

/** Read-only owner check for an explicit, externally serialized startup recovery. */
export function isCodevalancheFileLockTokenOwnerAlive(token: string): boolean {
  const [pidText, , , generation] = token.trim().split(":")
  const pid = Number(pidText)
  if (!Number.isInteger(pid) || pid <= 0) return true
  return isLockHolderAlive({ holderGenerations: new Map(), mayQueryProcessGeneration: true }, token, pid, generation)
}

function maybeRemoveStaleLock(acquisition: CodevalancheFileLockAcquisition): void {
  const { lockPath, staleMs } = acquisition
  try {
    const info = fs.statSync(/*turbopackIgnore: true*/ lockPath)
    const token = fs.readFileSync(/*turbopackIgnore: true*/ lockPath, "utf8").trim()
    const [pidText, , , generationText] = token.split(":")
    const pid = Number(pidText)
    const ownerRecorded = Number.isInteger(pid) && pid > 0
    if (ownerRecorded) {
      if (isLockHolderAlive(acquisition, token, pid, generationText)) return
    } else if (Date.now() - info.mtimeMs <= staleMs) {
      return
    }
    removeAbandonedFileLock(acquisition, token, ownerRecorded)
  } catch {
    // The next acquire attempt will re-check the lock state.
  }
}

/** A claim on an abandoned claim is allowed; deeper nesting stays busy. */
const ABANDONED_LOCK_CLAIM_INFIX = ".abandoned-"
const ABANDONED_LOCK_CLAIM_MAX_DEPTH = 2

/**
 * P1: removes the abandoned lock `token` names -- exactly that file, once.
 *
 * Two waiters can prove the same holder dead. Reading the token and then
 * deleting by name is two steps: the first waiter could delete it in between,
 * a third process could take the lock, and the second waiter's delete then
 * removed that live lock. So the remover must first win an ordinary lock of
 * this module named after the abandoned token (exclusive create, same token,
 * same dead-owner recovery if a remover dies holding it). Under that claim the
 * file cannot change: its holder is dead, every other remover needs the same
 * claim, a release deletes only its own token, and an acquire cannot create
 * over it. The re-read under the claim is therefore exact.
 */
function removeAbandonedFileLock(acquisition: CodevalancheFileLockAcquisition, token: string, ownerRecorded: boolean): void {
  const { lockPath, staleMs } = acquisition
  if (path.basename(lockPath).split(ABANDONED_LOCK_CLAIM_INFIX).length > ABANDONED_LOCK_CLAIM_MAX_DEPTH) return
  const claimPath = `${lockPath}${ABANDONED_LOCK_CLAIM_INFIX}${createHash("sha256").update(token).digest("hex").slice(0, 16)}`
  let release: (() => void) | null
  try {
    release = attemptFileLockAcquisition({ ...acquisition, lockPath: claimPath, timeoutMs: 0 })
  } catch {
    return // Another waiter is removing it; the next attempt re-reads the lock.
  }
  if (!release) return
  try {
    const info = fs.statSync(/*turbopackIgnore: true*/ lockPath)
    if (fs.readFileSync(/*turbopackIgnore: true*/ lockPath, "utf8").trim() !== token) return
    if (!ownerRecorded && Date.now() - info.mtimeMs <= staleMs) return
    fs.rmSync(/*turbopackIgnore: true*/ lockPath, { force: true })
  } finally {
    release()
  }
}

const releasedOwnFileLocks = new Map<string, string>()

function removeOwnedFileLock(lockPath: string, token: string): void {
  // The protected operation has ended. Remember only our exact claim if
  // Windows prevents cleanup; a future acquisition may retry this release.
  releasedOwnFileLocks.set(lockPath, token)
  try {
    if (fs.readFileSync(/*turbopackIgnore: true*/ lockPath, "utf8").trim() === token) fs.rmSync(/*turbopackIgnore: true*/ lockPath, { force: true })
    releasedOwnFileLocks.delete(lockPath)
  } catch {
    // A later read must still prove the exact token before deleting anything.
  }
}

/**
 * Lot G — G2 (REL-07): is the process that wrote this token still running?
 *
 * A dead pid is stale, as before. A live pid is the holder only if it is the
 * same process GENERATION: the token records the holder's OS process-start
 * fingerprint, and a live pid that answers with a different one (a pid reused
 * after a reboot, or this sidecar reborn under its predecessor's pid) cannot be
 * the holder. A fingerprint that cannot be read stays fail-closed busy, and a
 * legacy token that recorded none keeps the old pid-only rule.
 */
function isLockHolderAlive(
  acquisition: Pick<CodevalancheFileLockAcquisition, "holderGenerations" | "mayQueryProcessGeneration">,
  token: string,
  pid: number,
  recordedGeneration: string | undefined,
): boolean {
  if (!isProcessAlive(pid)) return false
  // Lot G — G2 (REL-07 follow-up): a recorded start time. Under this pid it is
  // this process only if it is this process's own start; a live foreign pid is
  // asked its OS start time (on contention only), and is the holder only
  // within the tolerance.
  const recordedStartMs = readRecordedLockOwnerStartMs(recordedGeneration)
  const known = acquisition.holderGenerations.get(token)
  if (recordedStartMs !== null) {
    if (pid === process.pid) return recordedGeneration === SELF_LOCK_OWNER_GENERATION
    if (known !== undefined) return known
    let observedStartMs: number | null = null
    if (acquisition.mayQueryProcessGeneration) {
      try {
        observedStartMs = readCanonicalProcessStartTimeMs(pid)
      } catch {
        observedStartMs = null
      }
    } else {
      // P1: an async waiter asks too. Until the OS answers, the holder stays
      // live (unreadable is live); a different start then frees a recycled pid.
      void readCanonicalProcessStartTimeMsAsync(pid).then(observed => {
        acquisition.holderGenerations.set(token, isLockOwnerStart(observed, recordedStartMs))
      }, () => undefined)
    }
    const sameProcess = isLockOwnerStart(observedStartMs, recordedStartMs)
    acquisition.holderGenerations.set(token, sameProcess)
    return sameProcess
  }
  if (!isProcessStartFingerprint(recordedGeneration)) return true
  if (known !== undefined) return known
  let observed: string | null
  try {
    observed = pid === process.pid
      ? readSelfLockOwnerGeneration(acquisition.mayQueryProcessGeneration)
      : acquisition.mayQueryProcessGeneration ? readCanonicalProcessStartFingerprint(pid) : null
  } catch {
    observed = null
  }
  const sameProcess = !isProcessStartFingerprint(observed) || observed === recordedGeneration
  acquisition.holderGenerations.set(token, sameProcess)
  return sameProcess
}

/** An unreadable start keeps the holder live; only a proven difference frees it. */
function isLockOwnerStart(observedStartMs: number | null, recordedStartMs: number): boolean {
  return observedStartMs === null || Math.abs(observedStartMs - recordedStartMs) <= LOCK_OWNER_START_TOLERANCE_MS
}

/**
 * Lot G — G2 (REL-07 follow-up): this process's start, as it knows it itself.
 * `performance.timeOrigin` trails the OS creation time by a few milliseconds
 * (measured 16-18 ms here), so a foreign holder is compared within a tolerance
 * far above that and far below any pid reuse after a crash or reboot. A false
 * "stale" would break a live holder's lock, so the tolerance errs wide.
 */
const SELF_LOCK_OWNER_GENERATION = `s${Math.round(performance.timeOrigin)}`
const LOCK_OWNER_START_TOLERANCE_MS = 30_000

function readRecordedLockOwnerStartMs(value: string | undefined): number | null {
  if (typeof value !== "string" || !/^s[1-9][0-9]{0,15}$/u.test(value)) return null
  const ms = Number(value.slice(1))
  return Number.isSafeInteger(ms) ? ms : null
}

/** Tokens written by REL-07 builds record an OS fingerprint instead; read on contention only. */
let selfLockOwnerGeneration: string | null | undefined

/**
 * This process's start fingerprint, read ONCE: the first read can launch a
 * helper, so a failure is remembered too and tokens then fall back to the
 * legacy pid-only shape instead of paying for the read on every lock.
 */
function readSelfLockOwnerGeneration(mayQuery: boolean): string | null {
  if (selfLockOwnerGeneration === undefined) {
    if (!mayQuery) return null
    let fingerprint: string | null = null
    try {
      fingerprint = readCanonicalProcessStartFingerprint(process.pid)
    } catch {
      fingerprint = null
    }
    selfLockOwnerGeneration = isProcessStartFingerprint(fingerprint) ? fingerprint : null
  }
  return selfLockOwnerGeneration
}

function isProcessStartFingerprint(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value)
}

function isProcessAlive(pid: number): boolean {
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

/**
 * Only the synchronous waiter may call this. It stops the thread, so anything
 * with an `await` above it on the stack must use `acquireFileLockAsync`.
 */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}
