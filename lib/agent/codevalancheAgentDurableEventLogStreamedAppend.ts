import fs from "node:fs"
import path from "node:path"

import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"
import {
  appendCodevalancheAgentDurableEventSteps,
  type CodevalancheAgentDurableEventLogAppender,
} from "./codevalancheAgentDurableEventLogAppend.ts"
import { freezeCodevalancheAgentDurableEventValue } from "./codevalancheAgentDurableEventLogResidentCache.ts"
import {
  continueCodevalancheDurableStepsSync,
  runCodevalancheDurableStepsSync,
  type CodevalancheDurableFsync,
  type CodevalancheDurableSteps,
} from "./codevalancheAgentDurableSteps.ts"
import {
  beginCodevalancheFileLockAttempts,
  CODEVALANCHE_FILE_LOCK_ATTEMPT_INTERVAL_MS,
  CODEVALANCHE_RUN_APPEND_LOCK_MAX_TIMEOUT_MS,
  setCodevalancheFileLockSameProcessSettler,
} from "./codevalancheFileLock.ts"

/**
 * STREAMED OUTPUT APPENDS: THE SAME DURABLE APPEND, ITS FSYNCS OFF THE EVENT LOOP.
 *
 * A run's output chunks (`tool.stdout` / `tool.stderr`) arrive in bursts -- a
 * pipe read can carry dozens of lines -- and each was a full durable append on
 * the sidecar's only thread: ~19 ms, ~8 ms of it six fsyncs. A burst held every
 * route behind it, and a steady Codex stream kept the thread busy end to end.
 * Here each chunk runs the very same append steps
 * (codevalancheAgentDurableEventLogAppend.ts) with each fsync handed to the
 * thread pool; the loop serves other work while the disk flushes.
 *
 * What does NOT change -- the durability contract:
 *  - every append is still ONE transaction with the same writes, renames and
 *    fsyncs in the same order (the steps are shared code); each step runs only
 *    after the previous fsync returned, and a failed fsync is thrown into the
 *    sequence where it was yielded, so the rollback runs exactly as before;
 *  - no grouping: one event, one journal entry, one head (recovery still sees
 *    only single-append transitions);
 *  - order: one FIFO per journal in this process, one append at a time, and
 *    every synchronous append or lock taker on that journal first finishes the
 *    whole FIFO (codevalancheFileLock.ts), so the journal order is the call
 *    order, as before;
 *  - nothing is acknowledged early: a queued chunk is invisible to every reader
 *    until its head and anchor are committed; only the writer's own seq
 *    bookkeeping sees it (`pendingEvents`), and a run's terminal and lifecycle
 *    events are synchronous appends that wait for every chunk before them. A
 *    chunk not yet durable is where a chunk still in the pipe buffer was: a
 *    crash loses both, a clean exit writes both (the `exit` drain below).
 *
 * WAITING FOR THE BACKLOG OFF THE LOOP FIRST (N24, 13 Oct 2026). That
 * synchronous wait is `drainJournal`: every chunk still queued is finished on
 * the loop, each a whole append. A burst outruns the pump -- the scenario's
 * 140 lines and one large chunk in ~28 ms, then the run's `tool.resolved` --
 * and the terminal append wrote all 142 there: 858 `fsyncSync`, ~2.9 s on C:
 * with every route and every other run's stream stopped (Sol measured 918 and
 * 218 s on the slow D: disk). `settle()` lets a writer that is already async
 * wait for the chunks queued before it OFF the loop, and only then make its
 * synchronous append, whose drain finds what arrived in between. It waits for
 * a position in the FIFO, not for an empty queue: chunks other runs queue
 * meanwhile do not hold it (`idle()` could starve under concurrent streams).
 * Nothing above changes -- the same steps, the same order, one transaction per
 * event, nothing acknowledged early -- and the drain stays the backstop for
 * every caller that cannot wait (sync appends, lock takers, `exit`).
 *
 * THE LOCK WAIT OFF THE LOOP TOO (13 Oct 2026). Each sequence took
 * `events.append.lock` the synchronous way, a `sleepSync` spin, on the loop.
 * While another process held it -- the journal worker opening or compacting
 * the journal -- the spin froze the sidecar, and the queue was what a Claude
 * turn's frames (`evidence.added`) were about to join: a browser-remote run
 * stopped inside the native pump's `write()`, no next poll, no closed input,
 * the turn never ended. The queue now asks for the lock once per turn of a
 * 20 ms timer and starts the head sequence only once it holds it
 * (`beginCodevalancheFileLockAttempts`: the same token, stale-owner recovery
 * and held error as every waiter). Waiting costs the loop nothing, so its
 * patience is the ceiling of the size-scaled wait. Past it the head chunk
 * fails as a timed-out synchronous take would have, its run's later chunks
 * with it. The head stays queued while it waits: the writer's numbering,
 * `settle()` and the drain all see it exactly where it was.
 */
export type CodevalancheAgentDurableEventLogStreamedAppends = {
  /** Queues an output chunk. False when the journal's queue is at its bound: the caller appends synchronously. */
  enqueue(event: CodevalancheAgentEvent): boolean
  /** Makes every chunk queued on this journal durable, in order, on this thread. */
  drain(): void
  /** True while one of THIS store's chunks is suspended between fsyncs, holding the append lock. */
  holdsAppendLock(): boolean
  /** RV-01: chunks queued or in flight on this journal. */
  queuedCount(): number
  /** The run's chunks not yet committed, in order: the writer's own view, never a reader's. */
  pendingEvents(runId: string): CodevalancheAgentEvent[]
  /** A queued chunk of this run failed: throws that error once, to the run's next writer call. */
  throwFailure(runId: string): void
  /** Resolves once nothing is queued or in flight on this journal. */
  idle(): Promise<void>
  /** Resolves once every chunk queued on this journal BEFORE the call is committed or has failed; later chunks do not hold it. Never rejects. */
  settle(): Promise<void>
}

/** Beyond this backlog a chunk is appended synchronously: the bound is backpressure, not a buffer. */
const MAX_QUEUED_EVENTS = 256
const MAX_QUEUED_BYTES = 1024 * 1024

/** `ticket`: the chunk's place in its journal's FIFO, counted from 1; what `settle()` waits for. `lockPatienceMs`: its store's wait for the append lock. */
type QueuedAppend = { appender: CodevalancheAgentDurableEventLogAppender; event: CodevalancheAgentEvent; bytes: number; ticket: number; lockPatienceMs: number }
type InFlightAppend = {
  item: QueuedAppend
  steps: CodevalancheDurableSteps<void>
  yielded: IteratorResult<CodevalancheDurableFsync, void>
}
type JournalQueue = {
  key: string
  queue: QueuedAppend[]
  queuedBytes: number
  inFlight: InFlightAppend | null
  pumpScheduled: boolean
  failures: Map<string, unknown>
  idleWaiters: Array<() => void>
  lastTicket: number
  /** In ticket order: each resolves once nothing at or before `through` is queued or in flight. */
  settleWaiters: Array<{ through: number; resolve: () => void }>
  /** The head chunk's wait for `events.append.lock`, by ticket; a drain or a new head starts afresh. */
  lockWait: { ticket: number; attempt(): (() => void) | null } | null
}
type PoolFsync = (fd: number, done: (error: Error | null) => void) => void

export function openCodevalancheAgentDurableEventLogStreamedAppends(input: {
  appender: CodevalancheAgentDurableEventLogAppender
  /** The thread-pool fsync. Injectable so a test can hold one open. */
  fsyncOffLoop?: PoolFsync
  /** How long a queued append waits off the loop for another holder's `events.append.lock`. */
  lockPatienceMs?: number
}): CodevalancheAgentDurableEventLogStreamedAppends {
  const { appender } = input
  const lockPatienceMs = input.lockPatienceMs ?? CODEVALANCHE_RUN_APPEND_LOCK_MAX_TIMEOUT_MS
  const key = journalKey(appender.paths.rootDir)
  const fsyncOffLoop: PoolFsync = input.fsyncOffLoop ?? ((fd, done) => fs.fsync(fd, (error) => done(error ?? null)))
  const existing = () => scope().journals.get(key)
  const journal = () => {
    const journals = scope().journals
    let found = journals.get(key)
    if (!found) {
      found = { key, queue: [], queuedBytes: 0, inFlight: null, pumpScheduled: false, failures: new Map(), idleWaiters: [], lastTicket: 0, settleWaiters: [], lockWait: null }
      journals.set(key, found)
    }
    return found
  }
  return {
    enqueue(event) {
      const current = journal()
      throwRecordedFailure(current, event.runId)
      if (current.queue.length >= MAX_QUEUED_EVENTS || current.queuedBytes >= MAX_QUEUED_BYTES) return false
      const line = JSON.stringify(event)
      // The writer's view must read exactly what the journal will hold.
      const frozen = freezeCodevalancheAgentDurableEventValue(JSON.parse(line) as CodevalancheAgentEvent)
      current.queue.push({ appender, event: frozen, bytes: line.length, ticket: (current.lastTicket += 1), lockPatienceMs })
      current.queuedBytes += line.length
      schedulePump(current, fsyncOffLoop)
      return true
    },
    drain() {
      const current = existing()
      if (current) drainJournal(current)
    },
    holdsAppendLock: () => existing()?.inFlight?.item.appender.cache === appender.cache,
    queuedCount: () => {
      const current = existing()
      return current ? current.queue.length + (current.inFlight ? 1 : 0) : 0
    },
    pendingEvents(runId) {
      const current = existing()
      if (!current) return []
      const pending: CodevalancheAgentEvent[] = []
      if (current.inFlight?.item.event.runId === runId) pending.push(current.inFlight.item.event)
      for (const item of current.queue) if (item.event.runId === runId) pending.push(item.event)
      return pending
    },
    throwFailure(runId) {
      const current = existing()
      if (current) throwRecordedFailure(current, runId)
    },
    idle() {
      const current = existing()
      if (!current || (!current.inFlight && current.queue.length === 0)) return Promise.resolve()
      return new Promise((resolve) => { current.idleWaiters.push(resolve) })
    },
    settle() {
      const current = existing()
      if (!current || settledThrough(current, current.lastTicket)) return Promise.resolve()
      const through = current.lastTicket
      return new Promise((resolve) => { current.settleWaiters.push({ through, resolve }) })
    },
  }
}

/** Nothing at or before `through` is queued or in flight: the FIFO keeps tickets in order, `fail()` only removes. */
function settledThrough(journal: JournalQueue, through: number): boolean {
  if (journal.inFlight && journal.inFlight.item.ticket <= through) return false
  return journal.queue.length === 0 || journal.queue[0]!.ticket > through
}

function resolveSettleWaiters(journal: JournalQueue): void {
  while (journal.settleWaiters.length > 0 && settledThrough(journal, journal.settleWaiters[0]!.through)) {
    journal.settleWaiters.shift()!.resolve()
  }
}

function throwRecordedFailure(journal: JournalQueue, runId: string): void {
  if (!journal.failures.has(runId)) return
  const error = journal.failures.get(runId)
  journal.failures.delete(runId)
  forgetIfIdle(journal)
  throw error
}

function schedulePump(journal: JournalQueue, fsyncOffLoop: PoolFsync, afterMs = 0): void {
  if (journal.pumpScheduled) return
  journal.pumpScheduled = true
  // One sequence at a time, each started on its own turn of the loop.
  const pump = () => {
    journal.pumpScheduled = false
    if (journal.inFlight || journal.queue.length === 0) return
    let fileLock: (() => void) | null
    try {
      fileLock = attemptHeadAppendLock(journal)
    } catch (error) {
      // Still held past its patience (or the lock file itself failed): the head fails, as a sync take would have.
      journal.lockWait = null
      fail(journal, takeNext(journal), error)
      afterSequence(journal, fsyncOffLoop)
      return
    }
    if (!fileLock) {
      schedulePump(journal, fsyncOffLoop, CODEVALANCHE_FILE_LOCK_ATTEMPT_INTERVAL_MS)
      return
    }
    journal.lockWait = null
    const item = takeNext(journal)
    const steps = appendCodevalancheAgentDurableEventSteps(item.appender, item.event, fileLock)
    advance(journal, item, steps, () => steps.next(), fsyncOffLoop)
  }
  if (afterMs > 0) setTimeout(pump, afterMs)
  else setImmediate(pump)
}

/** One non-blocking try at `events.append.lock` for the head chunk: its release, or null while another holder has it. */
function attemptHeadAppendLock(journal: JournalQueue): (() => void) | null {
  const head = journal.queue[0]!
  if (journal.lockWait?.ticket !== head.ticket) {
    const lockPath = path.join(head.appender.paths.rootDir, "events.append.lock")
    journal.lockWait = {
      ticket: head.ticket,
      ...beginCodevalancheFileLockAttempts({
        lockPath,
        onHeld: "codevalanche_agent_event_log_append_lock_held",
        timeoutMs: head.lockPatienceMs,
      }),
    }
  }
  return journal.lockWait.attempt()
}

function advance(
  journal: JournalQueue,
  item: QueuedAppend,
  steps: CodevalancheDurableSteps<void>,
  resume: () => IteratorResult<CodevalancheDurableFsync, void>,
  fsyncOffLoop: PoolFsync,
): void {
  let yielded: IteratorResult<CodevalancheDurableFsync, void>
  try {
    yielded = driving(resume)
  } catch (error) {
    journal.inFlight = null
    fail(journal, item, error)
    afterSequence(journal, fsyncOffLoop)
    return
  }
  if (yielded.done) {
    journal.inFlight = null
    afterSequence(journal, fsyncOffLoop)
    return
  }
  const suspended: InFlightAppend = { item, steps, yielded }
  journal.inFlight = suspended
  fsyncOffLoop(yielded.value.fsync, (error) => {
    // Finished synchronously meanwhile (`drainJournal`): that driver already
    // fsynced this handle on this thread, completed the sequence and closed it.
    if (journal.inFlight !== suspended) return
    advance(journal, item, steps, () => (error ? steps.throw(error) : steps.next()), fsyncOffLoop)
  })
}

/** Finishes the suspended sequence and every queued one, in order, on this thread. */
function drainJournal(journal: JournalQueue): void {
  // A head waiting for the lock from its timer is now taken the synchronous way, below.
  journal.lockWait = null
  driving(() => {
    const suspended = journal.inFlight
    if (suspended) {
      // From here the pool's answer for this sequence is ignored.
      journal.inFlight = null
      try {
        continueCodevalancheDurableStepsSync(suspended.steps, suspended.yielded)
      } catch (error) {
        fail(journal, suspended.item, error)
      }
    }
    while (journal.queue.length > 0) {
      const item = takeNext(journal)
      try {
        runCodevalancheDurableStepsSync(appendCodevalancheAgentDurableEventSteps(item.appender, item.event))
      } catch (error) {
        fail(journal, item, error)
      }
    }
  })
  afterSequence(journal, null)
}

function takeNext(journal: JournalQueue): QueuedAppend {
  const item = journal.queue.shift()!
  journal.queuedBytes -= item.bytes
  return item
}

/** A chunk that was not written: the run's later chunks would follow a gap, so they are dropped with it. */
function fail(journal: JournalQueue, item: QueuedAppend, error: unknown): void {
  journal.failures.set(item.event.runId, error)
  for (let index = journal.queue.length - 1; index >= 0; index -= 1) {
    const queued = journal.queue[index]!
    if (queued.event.runId !== item.event.runId) continue
    journal.queuedBytes -= queued.bytes
    journal.queue.splice(index, 1)
  }
}

function afterSequence(journal: JournalQueue, fsyncOffLoop: PoolFsync | null): void {
  resolveSettleWaiters(journal)
  if (journal.inFlight) return
  if (journal.queue.length > 0) {
    if (fsyncOffLoop) schedulePump(journal, fsyncOffLoop)
    return
  }
  const waiters = journal.idleWaiters
  journal.idleWaiters = []
  for (const resolve of waiters) resolve()
  forgetIfIdle(journal)
}

function forgetIfIdle(journal: JournalQueue): void {
  if (journal.inFlight || journal.queue.length > 0 || journal.failures.size > 0 || journal.idleWaiters.length > 0 || journal.settleWaiters.length > 0) return
  const journals = scope().journals
  if (journals.get(journal.key) === journal) journals.delete(journal.key)
}

function journalKey(rootDir: string): string {
  const resolved = path.resolve(rootDir)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

/**
 * The queues of this process, one per journal, on `globalThis` so every
 * bundled copy of this module shares them; `driving` marks the steps the
 * queues themselves are running, whose own lock takes must not drain.
 */
const STREAMED_APPENDS = Symbol.for("codevalanche.agent.durableEventLog.streamedAppends.v1")
type StreamedAppendsScope = { journals: Map<string, JournalQueue>; driving: number }
function scope(): StreamedAppendsScope {
  const holder = globalThis as typeof globalThis & { [STREAMED_APPENDS]?: StreamedAppendsScope }
  if (!holder[STREAMED_APPENDS]) {
    holder[STREAMED_APPENDS] = { journals: new Map(), driving: 0 }
    // A clean exit writes what was queued, as the synchronous append had.
    process.once("exit", () => {
      for (const journal of [...scope().journals.values()]) {
        try { drainJournal(journal) } catch { /* exiting: the journal's own recovery covers a partial append */ }
      }
    })
  }
  return holder[STREAMED_APPENDS]
}

function driving<T>(run: () => T): T {
  const current = scope()
  current.driving += 1
  try {
    return run()
  } finally {
    current.driving -= 1
  }
}

setCodevalancheFileLockSameProcessSettler((lockPath) => {
  const current = scope()
  if (current.driving > 0 || current.journals.size === 0) return
  const lockKey = journalKey(lockPath)
  for (const journal of [...current.journals.values()]) {
    if (lockKey.startsWith(`${journal.key}${path.sep}`)) drainJournal(journal)
  }
})
