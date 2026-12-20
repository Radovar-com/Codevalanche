import { getEnvironment } from '../config/environment.ts'
/**
 * One kernel host process, shared by every caller that needs one.
 *
 * # Why a pool instead of a spawn per call
 *
 * Each of `index.walk`, `index.candidates` and the workspace search adapter was
 * starting a host, asking one question and killing it. A single agent turn can
 * do all three, so a turn paid three process launches, three handshakes and
 * three teardowns to ask three questions of the same tree.
 *
 * Measured on this repository (Windows 11, release host binary): a launch plus
 * handshake is 3.8ms median, and eight cheap `indexWalk` calls cost 54.7ms as a
 * process per call against 20.6ms through the pool including the one launch —
 * 62% of the wall clock was setup and teardown.
 *
 * The cost is real but it was never the main argument. The main argument is
 * that a per-call process cannot do the things the agent loop needs next:
 * cancellation when a run is abandoned mid-walk, batching several requests
 * without three round trips of setup, and reuse of anything the host has
 * already computed. None of those are expressible against a process that exists
 * for the duration of one question.
 *
 * # What this deliberately is not
 *
 * Not a pool of many processes. One host per executable path, serving
 * concurrent callers over the same NDJSON stream, because the protocol already
 * multiplexes on request id and a second process would only add a second thing
 * that can be stale. Not a supervisor either: a host that dies is reported to
 * its in-flight callers and replaced on the next request, rather than
 * resurrected behind their backs into a state they cannot observe.
 *
 * It is a source of bounded parallelism. `codevalanche-native-host --kernel` admits
 * on one bounded reader, dispatches on 2..8 workers, and serializes only output
 * bytes and workspace mutations. See `concurrentBatchFromKernelHost`.
 *
 * # Lifetime
 *
 * Lazy on first use, kept while there is work, and shut down after `idleMillis`
 * of genuine silence so a desktop session that stops searching stops paying for
 * a process. `disposeAll` exists for tests and for shutdown paths that must not
 * leave a child behind.
 *
 * "Genuine silence" is two counters, not one. `waitingCallers` is how many
 * callers are still awaiting an answer; `outstandingRequests` is how many
 * requests the host has been handed and has not yet answered. They come apart
 * exactly when a caller gives up first — an abort, or a `timeoutMs` shorter than
 * the work — and a pool that watches only the first shuts a host down in the
 * middle of a walk it is still executing.
 *
 * # A live host must not be a reason THIS process stays alive
 *
 * A pooled host is a child process with three piped stdio streams, and every
 * one of those is a ref'd libuv handle in the parent. Until the child dies,
 * Node cannot exit. Measured on this repository: a script that performs one
 * `indexCandidates` call and then has nothing left to do finished its work in
 * 100ms and took 60,022ms to exit; the same script calling
 * `disposeAllKernelHosts` first exited 8ms after the work. That is not a slow
 * shutdown, it is the whole idle window billed to a process that was finished,
 * and it makes the Rust engines unusable from any CLI, one-shot script or test
 * child — and makes "it has been running fine" unfalsifiable, because the thing
 * being observed will not exit.
 *
 * The number moved while this was being fixed, which is worth recording. The
 * first report measured 29,936ms: that was `connectCodevalancheKernelHost`'s
 * handshake timer, which was never cleared on success, killing the host at the
 * 30s this pool passes as `handshakeTimeoutMs`. That defect is fixed in the
 * client. What is left is this pool's own `DEFAULT_IDLE_MILLIS`, so the hang
 * got thirty seconds LONGER, and the 60s idle window that the handshake timer
 * used to make unreachable is now exactly what a one-shot process waits out.
 *
 * Three mechanisms, each load bearing:
 *
 * 1. RELEASE THE CHILD'S HANDLES as soon as the handshake completes: `unref` on
 *    the process handle and on all three stdio pipes. `unref` on the
 *    ChildProcess alone is not enough, and was measured not to be — with the
 *    pipes still ref'd, a parent whose only child was a 10s sleeper was still
 *    alive at 1500ms, because the pipe carrying the host's replies is a handle
 *    in its own right. Unref'ing all four exits at 0ms.
 *
 * 2. HOLD THE LOOP OPEN WHILE THE POOL OWES SOMEBODY AN ANSWER. Once (1) is
 *    true, a script whose only outstanding work is a kernel request has, as far
 *    as libuv is concerned, nothing left to wait for; it may exit before the
 *    reply arrives and take the caller's answer with it. On Windows that does
 *    not happen today because a pending overlapped read counts as an active
 *    request — measured: `beforeExit` did not fire once during a 119ms walk
 *    with all four handles unref'd, and `getActiveResourcesInfo()` reported an
 *    empty list throughout. That is one platform's accounting, it is not a
 *    promise, and "the caller silently never gets its answer" is too expensive
 *    a failure to rest on it. The hold is therefore explicit and is derived
 *    from the same two counters as the idle shutdown, so it cannot drift out of
 *    step with them. NOT MEASURED: the POSIX behaviour. The hold exists so the
 *    guarantee does not depend on which of the two is right.
 *
 * 3. AN EXIT HOOK, because once (1) is true this process can exit at any moment
 *    with a host still alive, and on a platform that does not tear a process
 *    tree down with its parent that host is an orphan the user never started
 *    and cannot see. NOT PROVABLE ON THIS MACHINE, said plainly rather than
 *    asserted by a test that would pass for the wrong reason: every child here
 *    dies with its parent. Checked with a plain `node` grandchild that has
 *    nothing to do with kernels — gone 0ms after its parent exited, while the
 *    same grandchild spawned `detached` survived. So no test in this file can
 *    exhibit the orphan; what the tests do assert is what is attributable to
 *    this code, that the hook neither hangs nor changes the exit code.
 *
 * The hook is registered on `exit` only. `beforeExit` would also fire now that
 * the handles are released, and would even allow an awaited shutdown, but it is
 * a second teardown path with different rules (async permitted, re-entrant) for
 * no additional guarantee. Signals are deliberately NOT handled: a library that
 * installs a SIGINT handler changes the semantics of every application that
 * imports it, and would stop Ctrl+C reaching a CLI's own handler. A host killed
 * by a signal is left to the platform.
 *
 * # The unref reaches for a handle this module was not given
 *
 * Lifetime is this module's job, but the child belongs to
 * `connectCodevalancheKernelHost`, and `CodevalancheKernelSession` exposes `kill`,
 * `shutdown` and `exited` — no handle, no `unref`. The right shape is
 * `session.unref()` on that seam, and THIS POOL SHOULD DELEGATE TO IT THE DAY
 * IT EXISTS; `releaseChildProcessHandles` then becomes one line and this
 * paragraph goes away. Until then the pool finds the child in
 * `process._getActiveHandles()` by the pid the host reported in its own hello
 * (an integer the client already validated), at the one instant the child is
 * certainly alive and therefore certainly the only live process with that id.
 *
 * Rejected: `async_hooks`, which is a documented way to see a PROCESSWRAP as it
 * is created and which taxes every async resource in the host application for
 * the rest of its life to catch one spawn. Rejected: leaving the process to
 * hang, which is the bug.
 *
 * `process._getActiveHandles` is undocumented and may one day not exist. When
 * it does not, or the pid is not among the handles, the pool does not quietly
 * go back to hanging: `processHandleReleased` goes false and that host is
 * retired the moment it goes idle instead of being kept warm. The invariant —
 * a pooled host is never the reason this process is still running — holds
 * either way. What is lost is the warm host, worth 3.8ms a revival, and
 * `inspectKernelHost` reports which mode is in force so a test can tell the two
 * apart instead of guessing.
 *
 * That degradation is loud on purpose. A host retired the moment it goes idle
 * is not reused between two consecutive requests, so "consecutive requests
 * reuse one host process" in the test file goes red the day the discovery stops
 * working. A silent 3.8ms tax nobody notices for a year is the worse outcome.
 *
 * # A dead host is not handed to the next caller
 *
 * `session.exited` resolves on the child's `exit` EVENT, which is not when the
 * child dies. Measured: after `process.kill(pid, "SIGKILL")` the OS reported
 * the pid gone 179us later and Node delivered `exit` at 3385us — a 3.2ms window
 * in which the pool still believed it had a host, handed that corpse to the
 * next caller, and turned an innocent request into `host_exited` (measured at
 * 1ms) or an EPIPE on a stdin nobody is reading. 3.2ms is most of a host launch
 * and it widens under load.
 *
 * So the pool asks the operating system instead of waiting to be told.
 * `process.kill(pid, 0)` costs 1.60us — free against a 3.8ms launch or a 100ms
 * walk — and it cannot make things worse: a recycled pid can only produce the
 * old answer of "alive", never a false "dead".
 */

import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"

import {
  connectCodevalancheKernelHost,
  resolveCodevalancheKernelResponseFrameBytes,
  type CodevalancheKernelResponseFrameProfile,
  CodevalancheKernelRequestError,
  readCodevalancheLocalPrefixCacheCommittedResponse,
  type CodevalancheKernelCapability,
  type CodevalancheLocalPrefixCacheCommittedResponse,
  type CodevalancheKernelRequest,
  type CodevalancheKernelSession,
} from "./codevalancheNativeKernelClient.ts"
import { currentBorrowedGuard, type BorrowedGuard, withShareLease } from "./shareLeaseScope.ts"

type KernelHostConnector = typeof connectCodevalancheKernelHost
const defaultKernelHostConnector: KernelHostConnector = connectCodevalancheKernelHost
let kernelHostConnector: KernelHostConnector = defaultKernelHostConnector
const borrowedGuardKeys = new WeakMap<BorrowedGuard, string>()
const borrowedSettlements = new Set<Promise<unknown>>()

/** How long a host with no work outstanding stays alive. */
const DEFAULT_IDLE_MILLIS = 60_000

export class CodevalancheKernelHostPoolError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = "CodevalancheKernelHostPoolError"
    this.code = code
  }
}

type PooledHost = {
  readonly executablePath: string
  readonly capabilities: readonly CodevalancheKernelCapability[]
  readonly maxResponseFrameBytes: number
  readonly responseFrameProfile?: CodevalancheKernelResponseFrameProfile
  session: CodevalancheKernelSession | null
  /** In-flight `connect` — so ten simultaneous first callers start one process. */
  starting: Promise<CodevalancheKernelSession> | null
  /** Callers still awaiting an answer. */
  waitingCallers: number
  /** Requests handed to the host that it has not yet answered. */
  outstandingRequests: number
  readonly borrowed: boolean
  idleTimer: ReturnType<typeof setTimeout> | null
  disposed: boolean
  /**
   * Did the pool manage to release this host's process and pipe handles?
   *
   * False means this host IS keeping the process alive, so it is not allowed to
   * be kept warm — see `armIdleTimer`.
   */
  processHandleReleased: boolean
}

const hosts = new Map<string, PooledHost>()

// ---------------------------------------------------------------------------
// Process lifetime
// ---------------------------------------------------------------------------

/** The parts of a `ChildProcess` this module touches, and nothing else. */
type ReleasableChild = {
  readonly pid?: unknown
  readonly unref?: unknown
  readonly stdin?: unknown
  readonly stdout?: unknown
  readonly stderr?: unknown
}

function unrefIfPossible(value: unknown): boolean {
  if (!value || (typeof value !== "object" && typeof value !== "function")) return false
  const candidate = (value as { unref?: unknown }).unref
  if (typeof candidate !== "function") return false
  ;(candidate as () => void).call(value)
  return true
}

/**
 * Stop this process from being held open by one host's handles.
 *
 * Returns false when the child could not be found, which is a real answer and
 * not an error: the caller degrades that host to "retire when idle" rather than
 * pretending the release happened. See the header for why the discovery looks
 * like this and what should replace it.
 */
function releaseChildProcessHandles(pid: number): boolean {
  const list = (process as unknown as { _getActiveHandles?: () => unknown[] })._getActiveHandles
  if (typeof list !== "function") return false
  let child: ReleasableChild | null = null
  for (const handle of list.call(process)) {
    const candidate = handle as ReleasableChild | null
    // Matched on the pid the host announced, not on the constructor name: the
    // name is cosmetic and a subclass would break it, whereas a live pid
    // identifies exactly one process.
    if (
      candidate
      && typeof candidate.pid === "number"
      && candidate.pid === pid
      && typeof candidate.unref === "function"
    ) {
      child = candidate
      break
    }
  }
  if (!child) return false
  // All four, in this order. The process handle alone leaves the reply pipe
  // holding the loop, which is the measurement in the header.
  const released = unrefIfPossible(child)
  unrefIfPossible(child.stdin)
  unrefIfPossible(child.stdout)
  unrefIfPossible(child.stderr)
  return released
}

/**
 * Is this pid a live process right now, as the operating system sees it?
 *
 * `EPERM` counts as alive: the pid exists and belongs to somebody else, which
 * after pid recycling means our host is gone — but reporting "alive" there is
 * the pre-existing behaviour and costs one wasted request, while reporting
 * "dead" for a live host would kill a working process. The check is only ever
 * allowed to be more careful than the old code, never less.
 */
function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    if (process.platform === "linux") {
      // kill(pid, 0) still succeeds for an exited child until Node reaps it.
      // Read the OS state before the exit event can reach the pooled session.
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
        const state = stat[stat.lastIndexOf(")") + 2]
        if (state === "Z" || state === "X" || state === "x") return false
      } catch {
        // If procfs is unavailable, retain the existing kill-based check.
      }
    }
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === "EPERM"
  }
}

/**
 * The pool's own claim on the event loop, held exactly while it owes an answer.
 *
 * A timer rather than anything cleverer because Node offers no "keep the loop
 * alive" primitive; 2^31-1 ms is the longest one Node accepts without wrapping,
 * and it is never allowed to fire — it is cleared the moment the work drains.
 */
let eventLoopHold: ReturnType<typeof setTimeout> | null = null
let pendingDisposals = 0

function poolOwesAnAnswer(): boolean {
  if (pendingDisposals > 0) return true
  for (const host of hosts.values()) {
    if (hostIsBusy(host)) return true
  }
  return false
}

/**
 * Recomputed from the counters rather than incremented alongside them.
 *
 * A second counter kept in step by hand is how a hold leaks and turns a 60
 * second hang into a permanent one; deriving it means a missed call site delays
 * a transition by one event instead of wedging the process forever.
 */
function syncEventLoopHold(): void {
  const needed = poolOwesAnAnswer()
  if (needed && eventLoopHold === null) {
    eventLoopHold = setTimeout(() => {
      eventLoopHold = null
    }, 2_147_483_647)
  } else if (!needed && eventLoopHold !== null) {
    clearTimeout(eventLoopHold)
    eventLoopHold = null
  }
}

let exitHookInstalled = false

/**
 * Kill whatever is still pooled when this process exits.
 *
 * Registered on first use rather than at import, because a module that installs
 * a process-wide listener merely by being imported is rude to every process
 * that only wanted the types.
 *
 * Everything in the handler is synchronous. An `exit` listener runs on the way
 * out: a promise queued there never settles, an `await` never resumes, and
 * `session.exited` would be waited on forever by nobody. `session.kill()` is a
 * signal and returns immediately, which is the whole reason it is what gets
 * called here instead of `disposeAllKernelHosts`. The map is cleared first so
 * nothing can hand a session out again, and each kill is caught so that a child
 * which is already gone cannot turn a clean exit into a crash.
 *
 * KNOWN GAP: a host whose handshake has not finished is not in `hosts` with a
 * session yet, so this cannot kill it. Nothing in an exit handler can — the
 * connect promise will never resolve.
 */
function installProcessExitHook(): void {
  if (exitHookInstalled) return
  exitHookInstalled = true
  process.on("exit", () => {
    const live: CodevalancheKernelSession[] = []
    for (const host of hosts.values()) {
      host.disposed = true
      if (host.session && !(host.borrowed && hostIsBusy(host))) live.push(host.session)
      host.session = null
    }
    hosts.clear()
    for (const session of live) {
      try {
        session.kill()
      } catch {
        // Teardown is best effort by definition: there is no one left to tell.
      }
    }
  })
}

// ---------------------------------------------------------------------------
// Pool bookkeeping
// ---------------------------------------------------------------------------

function keyOf(executablePath: string, capabilities: readonly CodevalancheKernelCapability[], maxResponseFrameBytes?: number, responseFrameProfile?: CodevalancheKernelResponseFrameProfile): string {
  return `${executablePath} ${[...capabilities].sort().join(",")} response:${resolveCodevalancheKernelResponseFrameBytes(maxResponseFrameBytes, responseFrameProfile)}${responseFrameProfile ? ` profile:${responseFrameProfile}` : ""}`
}

function hostIsBusy(host: PooledHost): boolean {
  return host.waitingCallers > 0 || host.outstandingRequests > 0
}

function clearIdleTimer(host: PooledHost): void {
  if (host.idleTimer === null) return
  clearTimeout(host.idleTimer)
  host.idleTimer = null
}

function armIdleTimer(host: PooledHost, idleMillis: number): void {
  clearIdleTimer(host)
  if (hostIsBusy(host) || host.session === null) return
  // A host whose handles could not be released is itself the reason this
  // process cannot exit, so it does not get to be kept warm. Zero rather than
  // an immediate kill so that a caller already on its way in — the next
  // request in a sequential pair — still finds the session on this turn.
  const window = host.processHandleReleased ? idleMillis : 0
  host.idleTimer = setTimeout(() => {
    host.idleTimer = null
    if (hostIsBusy(host) || host.session === null) {
      // Should be unreachable: every entry point clears the timer before it
      // makes the host busy, and `clearTimeout` does stop a timer already
      // collected for the current timers phase (checked, not assumed). Kept
      // because the previous version RETURNED here, and if the branch is ever
      // reached, returning leaves a host with no timer at all — alive until
      // some later request happens to finish. Re-arming restarts the full idle
      // window, which is what "idle for idleMillis" is supposed to mean.
      armIdleTimer(host, idleMillis)
      return
    }
    const session = host.session
    host.session = null
    session.kill()
  }, window)
  // A pending idle timer must not be the reason a Node process refuses to exit.
  host.idleTimer.unref?.()
}

/** Re-decide both lifetimes — this host's, and this process's. */
function settleLifetimes(host: PooledHost, idleMillis: number): void {
  armIdleTimer(host, idleMillis)
  syncEventLoopHold()
}

/**
 * Drop this session from the pool and kill it.
 *
 * Used when the session is no longer safe to hand to the next caller, as
 * opposed to `disposeAll`, which is shutdown. The pool stops tracking it before
 * the kill so nothing can pick it up in between.
 */
function retireSession(host: PooledHost): void {
  clearIdleTimer(host)
  const session = host.session
  host.session = null
  session?.kill()
}

/**
 * Did this failure come from the host, or from the machinery around it?
 *
 * `CodevalancheKernelRequestError` is the host answering "no" — a bad root, an empty
 * needle, a capability it was not granted. The session is healthy and the next
 * caller can have it.
 *
 * Everything else — `host_exited`, `unexpected_reply`, `malformed_frame`,
 * `frame_too_large`, a write that failed on a broken stdin, `request_timeout` —
 * says only that the pool does not know what state the stream is in. That is
 * not a session to hand on. Widened from the `request_timeout` special case it
 * replaces, deliberately erring toward a 3.8ms relaunch instead of toward
 * guessing. Bulk wait deadlines are separate: the client leaves that wire
 * request pending, so the pool can keep accounting for its eventual answer.
 *
 * The timeout case is the one with a measurement behind it. A `timeoutMs`
 * shorter than the work does not stop the host: it deletes the client's pending
 * entry for that id, so when the host does answer, the client finds no waiter,
 * declares `unexpected_reply` and tears the session down — taking whichever
 * innocent caller happened to be using it next. Measured: a request timed out
 * at 1ms against a ~104ms walk, then a second unrelated request on the same
 * pooled host was rejected with `unexpected_reply`. Ids are monotonic and never
 * reused, so the stale reply cannot be delivered to a later caller as if it
 * were theirs; the damage is the teardown, not misattribution.
 */
function isHostAnswer(error: unknown): boolean {
  return error instanceof CodevalancheKernelRequestError
}

async function sessionFor(
  host: PooledHost,
  handshakeTimeoutMs: number,
): Promise<CodevalancheKernelSession> {
  const pooled = host.session
  if (pooled) {
    if (pidIsAlive(pooled.hello.pid)) return pooled
    // The child is gone and Node has not delivered `exit` yet. Handing this
    // session out is the corpse window in the header: the caller would write
    // into a dead pipe and get `host_exited` or EPIPE for a fault that is
    // entirely the pool's. Retire it and launch a replacement below, which is
    // the module's stated contract — dead hosts are replaced on the next
    // request, not resurrected under an in-flight one.
    retireSession(host)
  }
  if (host.starting) return host.starting

  host.starting = kernelHostConnector({
    executablePath: host.executablePath,
    clientName: "codevalanche-kernel-pool",
    capabilities: [...host.capabilities],
    args: ["--kernel"],
    handshakeTimeoutMs,
    maxResponseFrameBytes: host.maxResponseFrameBytes,
    ...(host.responseFrameProfile ? { responseFrameProfile: host.responseFrameProfile } : {}),
    detached: host.borrowed,
  })
    .then((session) => {
      // Released before the session is published, so no caller can ever see a
      // pooled host whose handles are still holding this process open.
      host.processHandleReleased = releaseChildProcessHandles(session.hello.pid)
      host.session = session
      host.starting = null
      // A host that dies on its own — crash, kill, OOM — must not be handed to
      // the next caller as though it were alive. This fires at the `exit`
      // event; `sessionFor` covers the window before it.
      void session.exited.then(() => {
        if (host.session === session) host.session = null
      })
      return session
    })
    .catch((error: unknown) => {
      host.starting = null
      throw new CodevalancheKernelHostPoolError(
        "kernel_host_unavailable",
        `the kernel host could not be started: ${error instanceof Error ? error.message : String(error)}`,
      )
    })

  return host.starting
}

/**
 * Run one request against the shared host.
 *
 * `signal` aborts the caller's wait. It does not stop the host from finishing
 * the work — the protocol has no cancel frame yet — and saying so here is
 * deliberate: an abort that silently left a request running while its caller
 * believed it cancelled would be worse than no abort at all. What it does
 * guarantee is that the caller stops waiting and the reply is discarded.
 *
 * The pool keeps counting that abandoned request until the host answers it, so
 * the idle shutdown cannot fire underneath work the host is still doing — and,
 * for the same reason, this process stays alive until that answer arrives.
 */
export async function requestFromKernelHost(input: {
  readonly executablePath: string
  readonly capabilities: readonly CodevalancheKernelCapability[]
  readonly request: CodevalancheKernelRequest
  readonly timeoutMs?: number
  readonly handshakeTimeoutMs?: number
  readonly maxResponseFrameBytes?: number
  readonly responseFrameProfile?: CodevalancheKernelResponseFrameProfile
  readonly idleMillis?: number
  readonly signal?: AbortSignal
  readonly borrowedGuard?: BorrowedGuard
  /** Process-local refusal fence, never serialized into the native request or used as a grant. */
  readonly assertBeforeSend?: () => void
}): Promise<Record<string, unknown>> {
  const maxResponseFrameBytes = resolveCodevalancheKernelResponseFrameBytes(input.maxResponseFrameBytes, input.responseFrameProfile)
  const guard = input.borrowedGuard ?? currentBorrowedGuard()
  if (guard
    && input.request.type !== "fsWriteAtomic"
    && input.request.type !== "fsLocalPrefixCacheCommit") {
    throw new CodevalancheKernelHostPoolError(
      "borrowed_guard_scope_refused",
      "a borrowed filesystem guard authorizes one registered resource mutation",
    )
  }
  if (guard && !borrowedGuardKeys.has(guard)) borrowedGuardKeys.set(guard, randomUUID())
  const key = `${keyOf(input.executablePath, input.capabilities, maxResponseFrameBytes, input.responseFrameProfile)}${guard ? ` borrowed:${borrowedGuardKeys.get(guard)}` : ""}`
  let host = hosts.get(key)
  if (!host) {
    installProcessExitHook()
    host = {
      executablePath: input.executablePath,
      capabilities: [...input.capabilities],
      maxResponseFrameBytes,
      ...(input.responseFrameProfile ? { responseFrameProfile: input.responseFrameProfile } : {}),
      session: null,
      starting: null,
      waitingCallers: 0,
      outstandingRequests: 0,
      borrowed: guard !== undefined,
      idleTimer: null,
      disposed: false,
      processHandleReleased: false,
    }
    hosts.set(key, host)
  }

  if (input.signal?.aborted) {
    throw new CodevalancheKernelHostPoolError("kernel_request_aborted", "the request was aborted before it started")
  }

  const idleMillis = input.idleMillis ?? DEFAULT_IDLE_MILLIS
  clearIdleTimer(host)
  host.waitingCallers += 1
  // Taken here and nowhere else on the way in: a request can only become
  // outstanding while the caller that issued it is still counted as waiting, so
  // this one transition covers every path into "the pool owes an answer".
  syncEventLoopHold()
  const signal = input.signal
  let onAbort: (() => void) | null = null
  let callerTimer: ReturnType<typeof setTimeout> | undefined
  try {
    const session = await sessionFor(host, input.handshakeTimeoutMs ?? 30_000)
    // Re-checked after the await: `disposeAllKernelHosts` may have run while
    // this caller was waiting for the handshake, and handing back a session the
    // pool has already disowned would leave a process nothing tracks.
    if (host.disposed) {
      throw new CodevalancheKernelHostPoolError(
        "kernel_host_disposed",
        "the kernel host pool was disposed while this request was starting",
      )
    }
    assertKernelRequestCurrent(input.assertBeforeSend)
    let bulkDeadlineReject: ((error: Error) => void) | undefined
    const bulkDeadline = new Promise<never>((_resolve, reject) => { bulkDeadlineReject = reject })
    const reply = guard
      ? requestWithBorrowedGuard(
          session,
          guard,
          input.request as BorrowedKernelRequest,
          input.assertBeforeSend,
          () => { if (host!.session === session) retireSession(host!) },
        )
      : session.request(input.request, input.timeoutMs, bulkDeadlineReject)
    if (guard) {
      borrowedSettlements.add(reply)
      void reply.then(
        () => borrowedSettlements.delete(reply),
        () => borrowedSettlements.delete(reply),
      )
    }
    const tracked = host
    tracked.outstandingRequests += 1

    // Attached before the caller's own handlers, so the wire accounting settles
    // first and `armIdleTimer` never sees a moment where both counters read
    // zero while the host is mid-request.
    //
    // This is also the sink that keeps an abandoned reply from becoming an
    // unhandled rejection: the request promise outlives a caller that aborted,
    // and its eventual failure must not crash the process that stopped caring.
    void reply.then(
      () => {
        tracked.outstandingRequests -= 1
        settleLifetimes(tracked, idleMillis)
      },
      (error: unknown) => {
        tracked.outstandingRequests -= 1
        if (tracked.session === session && !isHostAnswer(error) && !guard) {
          // Retiring here keeps the teardown attributable to the request that
          // caused it, and the next caller pays one 3.8ms launch instead of a
          // protocol fault it had no part in.
          retireSession(tracked)
        }
        settleLifetimes(tracked, idleMillis)
      },
    )

    // Only bulk requests use this caller deadline; the wire request stays pending and counted until its verified
    // reply, so a deadline cannot kill unrelated work or trigger idle exit. Ordinary timeouts keep the old policy.
    let callerReply = guard ? reply : Promise.race([reply, bulkDeadline])
    if (guard && input.timeoutMs !== undefined) {
      callerReply = Promise.race([
        reply,
        new Promise<never>((_resolve, reject) => {
          callerTimer = setTimeout(() => reject(new CodevalancheKernelHostPoolError(
            "kernel_wait_timeout",
            "the caller stopped waiting; native borrowed settlement remains outstanding",
          )), input.timeoutMs)
        }),
      ])
    }

    if (!signal) {
      return await callerReply
    }

    // The abort listener is REMOVED in the finally below. Without that, a long
    // lived signal — an agent run's controller, reused across a whole turn —
    // accumulates one listener per request and keeps every rejected promise's
    // closure alive with it. `{ once: true }` does not help: it only fires once,
    // it does not detach on the happy path.
    return await Promise.race([
      callerReply,
      new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          reject(new CodevalancheKernelHostPoolError(
            "kernel_request_aborted",
            "the caller stopped waiting; the host may still be finishing this request",
          ))
        }
        if (signal.aborted) onAbort()
        else signal.addEventListener("abort", onAbort)
      }),
    ])
  } finally {
    // A caller timer never owns the native request. Clearing it changes only
    // whether this caller is still waiting; `reply` remains in the tracked set.
    if (signal && onAbort) signal.removeEventListener("abort", onAbort)
    if (callerTimer) clearTimeout(callerTimer)
    host.waitingCallers -= 1
    settleLifetimes(host, idleMillis)
  }
}

/**
 * Run several requests concurrently against one bounded host runtime.
 *
 * Request ids multiplex the stream and answers arrive in completion order.
 * Admission is bounded, so this is overlap without an unbounded memory queue.
 * Workspace mutations still share one receipt/journal lock; compute and read
 * requests do not wait behind an unrelated slow request.
 *
 * Every result is returned, successes and failures alike, so one refused
 * request does not discard the answers to the others. A caller that needs
 * all-or-nothing checks the outcomes; a caller that does not, does not.
 */
export async function concurrentBatchFromKernelHost(input: {
  readonly executablePath: string
  readonly capabilities: readonly CodevalancheKernelCapability[]
  readonly requests: readonly CodevalancheKernelRequest[]
  readonly timeoutMs?: number
  readonly handshakeTimeoutMs?: number
  readonly maxResponseFrameBytes?: number
  readonly responseFrameProfile?: CodevalancheKernelResponseFrameProfile
  readonly idleMillis?: number
  readonly signal?: AbortSignal
}): Promise<ReadonlyArray<
  | { readonly ok: true; readonly reply: Record<string, unknown> }
  | { readonly ok: false; readonly error: Error }
>> {
  // Issued together so the host can dispatch them independently.
  return Promise.all(input.requests.map(async (request) => {
    try {
      return {
        ok: true as const,
        reply: await requestFromKernelHost({ ...input, request }),
      }
    } catch (error) {
      return { ok: false as const, error: error instanceof Error ? error : new Error(String(error)) }
    }
  }))
}

/**
 * Is a host currently running for this executable and capability set?
 *
 * Asks the operating system, not the pool's memory of the last `exit` event, so
 * that a host killed a moment ago reads as gone rather than as running. A
 * predicate that lies for 3.2ms is a predicate a caller cannot use to decide
 * anything.
 */
export function kernelHostIsRunning(
  executablePath: string,
  capabilities: readonly CodevalancheKernelCapability[],
  maxResponseFrameBytes?: number,
  responseFrameProfile?: CodevalancheKernelResponseFrameProfile,
): boolean {
  const session = hosts.get(keyOf(executablePath, capabilities, maxResponseFrameBytes, responseFrameProfile))?.session
  return session != null && pidIsAlive(session.hello.pid)
}

export type KernelHostInspection = {
  readonly running: boolean
  /** The host process id, so a test can tell survival from replacement. */
  readonly pid: number | null
  readonly waitingCallers: number
  readonly outstandingRequests: number
  readonly idleShutdownArmed: boolean
  /**
   * Did the pool release this host's process and pipe handles?
   *
   * False means the fallback is in force: this host is retired as soon as it
   * goes idle, because it is holding the process open.
   */
  readonly processHandleReleased: boolean
  /** Is the pool holding this process's event loop open right now? */
  readonly holdingEventLoop: boolean
}

/**
 * What the pool currently believes about one host. Null when none is pooled.
 *
 * Exported for tests. The alternative is a test that waits out the idle window
 * and infers the decision from whether a process happened to survive, which
 * turns a lifecycle assertion into a race with the scheduler and passes on a
 * slow machine for the wrong reason. The interesting states here — a caller
 * gone while a request is still outstanding, a host dead but not yet reaped —
 * last microseconds, so they have to be observed at the instant they exist
 * rather than sampled later.
 *
 * `pid` deliberately still reports a host the OS says is dead while the session
 * object is still pooled: `running: false` with a `pid` is exactly the corpse
 * window, and a test needs to be able to prove it was standing in it.
 */
export function inspectKernelHost(
  executablePath: string,
  capabilities: readonly CodevalancheKernelCapability[],
  borrowedGuard?: BorrowedGuard,
  maxResponseFrameBytes?: number,
  responseFrameProfile?: CodevalancheKernelResponseFrameProfile,
): KernelHostInspection | null {
  const borrowedKey = borrowedGuard ? borrowedGuardKeys.get(borrowedGuard) : undefined
  const host = hosts.get(
    `${keyOf(executablePath, capabilities, maxResponseFrameBytes, responseFrameProfile)}${borrowedKey ? ` borrowed:${borrowedKey}` : ""}`,
  )
  if (!host) return null
  return {
    running: host.session != null && pidIsAlive(host.session.hello.pid),
    pid: host.session?.hello.pid ?? null,
    waitingCallers: host.waitingCallers,
    outstandingRequests: host.outstandingRequests,
    idleShutdownArmed: host.idleTimer !== null,
    processHandleReleased: host.processHandleReleased,
    holdingEventLoop: eventLoopHold !== null,
  }
}

/**
 * Stop every pooled host.
 *
 * Tests need this because a surviving child keeps the runner alive; shutdown
 * paths need it because a desktop app that exits with an orphaned kernel host
 * leaves a process the user cannot see and did not start.
 *
 * It holds the event loop across its own await. With the child's handles
 * released there may be nothing else ref'd, and a shutdown that let the process
 * exit before the children were reaped would defeat its own purpose.
 */
export async function disposeAllKernelHosts(): Promise<void> {
  pendingDisposals += 1
  syncEventLoopHold()
  try {
    await Promise.allSettled([...borrowedSettlements])
    const pending: Array<Promise<unknown>> = []
    for (const host of hosts.values()) {
      host.disposed = true
      clearIdleTimer(host)
      const session = host.session
      host.session = null
      if (session) {
        session.kill()
        pending.push(session.exited)
      }
    }
    hosts.clear()
    await Promise.all(pending)
  } finally {
    pendingDisposals -= 1
    syncEventLoopHold()
  }
}

export async function commitLocalPrefixCacheFromKernelHost(input: {
  readonly executablePath: string
  readonly guard: BorrowedGuard
  readonly lease: { readonly id: string; readonly digest: string }
  readonly request: Extract<CodevalancheKernelRequest, { type: "fsLocalPrefixCacheCommit" }>
  readonly timeoutMs?: number
}): Promise<CodevalancheLocalPrefixCacheCommittedResponse> {
  const request = input.request
  if (request.requestLeaseId !== input.lease.id
    || request.requestLeaseDigest !== input.lease.digest) {
    throw new CodevalancheKernelHostPoolError(
      "prefix_cache_request_lease_mismatch",
      "native request is not bound to the issued request lease",
    )
  }
  const raw = await withShareLease(input.guard, () => requestFromKernelHost({
    executablePath: input.executablePath,
    capabilities: ["workspace_write"],
    request,
    timeoutMs: input.timeoutMs,
  }))
  const committed = readCodevalancheLocalPrefixCacheCommittedResponse(raw)
  if (!committed
    || committed.operationId !== request.operationId
    || committed.requestLeaseId !== input.lease.id
    || committed.requestLeaseDigest !== input.lease.digest
    || committed.cacheRootIdentitySha256 !== request.cacheRootIdentitySha256
    || committed.cacheNamespaceSha256 !== request.cacheNamespaceSha256
    || committed.slotId !== request.slotId
    || committed.slotIdentityBeforeSha256 !== request.slotIdentityBeforeSha256
    || committed.save.filename !== request.finalFilename
    || committed.save.bytes !== request.saveBytes
    || committed.save.sha256 !== request.saveSha256
    || committed.index.filename !== request.indexFilename
    || committed.index.beforeSha256 !== request.indexBeforeSha256
    || committed.index.afterSha256 !== request.indexAfterSha256
    || committed.index.entryCountAfter !== request.entryCountAfter
    || committed.index.totalBytesAfter !== request.totalBytesAfter
    || JSON.stringify(committed.deletedTargets) !== JSON.stringify(
      request.deleteTargets.map(target => ({
        filename: target.filename,
        identitySha256: target.identitySha256,
      })),
    )) {
    throw new CodevalancheKernelHostPoolError(
      "prefix_cache_receipt_correlation_mismatch",
      "native prefix-cache receipt does not match the issued lease and admitted transaction",
    )
  }
  return committed
}

export async function withCodevalancheKernelHostConnectorForTest<T>(
  connector: KernelHostConnector,
  callback: () => Promise<T>,
): Promise<T> {
  if (getEnvironment().NODE_ENV !== "test") throw new Error("kernel_host_test_connector_refused")
  if (kernelHostConnector !== defaultKernelHostConnector) {
    throw new Error("kernel_host_test_connector_nested")
  }
  kernelHostConnector = connector
  try {
    return await callback()
  } finally {
    kernelHostConnector = defaultKernelHostConnector
  }
}

type BorrowedKernelRequest = Extract<
  CodevalancheKernelRequest,
  { type: "fsWriteAtomic" | "fsLocalPrefixCacheCommit" }
>

async function requestWithBorrowedGuard(
  session: CodevalancheKernelSession,
  guard: BorrowedGuard,
  request: BorrowedKernelRequest,
  assertBeforeSend?: () => void,
  refusedBeforeCommit?: () => void,
) {
  const resource = request.type === "fsWriteAtomic"
    ? "workspace-agent-tool-history"
    : "local-prefix-cache"
  const operationId = request.type === "fsWriteAtomic" ? randomUUID() : request.operationId
  let offer: Record<string, unknown>
  try {
    offer = JSON.parse(guard.offer(session.hello.pid, operationId, JSON.stringify(request)))
  } catch (error) {
    throw new CodevalancheKernelHostPoolError(
      "borrow_offer_invalid",
      error instanceof Error ? error.message : String(error),
    )
  }
  const requestSha256 = stringField(offer, "operationSha256", "borrow_offer_invalid")
  const protocolSha256 = stringField(offer, "protocolSha256", "borrow_offer_invalid")
  const receiverBirth = stringField(offer, "receiverBirth", "borrow_offer_invalid")
  const files = Array.isArray(offer.files) ? offer.files : []
  const anchor = files[0]
  const anchorIdentity = anchor && typeof anchor === "object"
    ? stringField(anchor as Record<string, unknown>, "identity", "borrow_offer_invalid")
    : ""
  const offeredResource = offer.resource ?? (request.type === "fsWriteAtomic" ? resource : undefined)
  if (offeredResource !== resource
    || offer.operationId !== operationId
    || offer.receiverPid !== session.hello.pid
    || !anchorIdentity) {
    throw new CodevalancheKernelHostPoolError("borrow_offer_invalid", "sender offer binding is incomplete")
  }
  const accepted = await session.request({ type: "fsBorrowOffer", offer }, 0)
  if (accepted.result !== "borrowAccepted"
    || accepted.operationId !== operationId
    || accepted.pid !== session.hello.pid
    || accepted.birth !== receiverBirth
    || accepted.anchorIdentity !== anchorIdentity
    || accepted.requestSha256 !== requestSha256
    || accepted.protocolSha256 !== protocolSha256) {
    throw new CodevalancheKernelHostPoolError("borrow_ack_identity_mismatch", "native offer ACK did not bind the exact sender evidence")
  }
  try { assertKernelRequestCurrent(assertBeforeSend) } catch (error) {
    // The actual resource mutation has not been sent. Retire the exact owned
    // borrowed receiver so its accepted offer cannot outlive the sender guard.
    refusedBeforeCommit?.()
    throw error
  }
  const committed = await session.request({
    type: "fsBorrowCommit",
    operationId,
    requestSha256,
  }, 0)
  if (committed.result !== "borrowCommitted"
    || committed.operationId !== operationId
    || committed.requestSha256 !== requestSha256
    || typeof committed.receiptSha256 !== "string"
    || !/^[a-f0-9]{64}$/u.test(committed.receiptSha256)
    || !committed.response
    || typeof committed.response !== "object"
    || Array.isArray(committed.response)) {
    throw new CodevalancheKernelHostPoolError("borrow_commit_invalid", "native commit receipt is incomplete or mismatched")
  }
  return committed.response as Record<string, unknown>
}

function assertKernelRequestCurrent(check?: () => void): void {
  if (check === undefined) return
  if (typeof check !== "function") throw new CodevalancheKernelHostPoolError("kernel_request_fence_invalid", "a native request fence must be a private callback")
  const result: unknown = check()
  if (result === undefined) return
  // Reject async/non-void callbacks before any native mutation. An accidental
  // rejected Promise must not escape as a process-level unhandled rejection.
  void Promise.resolve(result).catch(() => {})
  throw new CodevalancheKernelHostPoolError("kernel_request_fence_invalid", "a native request fence must synchronously succeed or refuse")
}

function stringField(
  value: Record<string, unknown>,
  field: string,
  code: string,
): string {
  const candidate = value[field]
  if (typeof candidate !== "string" || candidate.length === 0) {
    throw new CodevalancheKernelHostPoolError(code, `missing ${field}`)
  }
  return candidate
}
