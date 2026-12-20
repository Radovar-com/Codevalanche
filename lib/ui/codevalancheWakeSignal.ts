/**
 * ONE WAKE, NOT THREE EVENTS — and a ceiling on what a wake is allowed to start.
 *
 * WHAT A RESUME LOOKS LIKE TO A PAGE. Nothing tells a renderer the machine
 * slept. What arrives instead is a small burst of ordinary events —
 * `visibilitychange` to visible, `online` when the adapter comes back, `focus`
 * when the window is raised, plus `focusin` and `pageshow` on some paths — and
 * a wall clock that has moved while no script of ours ran. Every one of those
 * events means the same thing ("we may have missed something, go and look"),
 * and a surface that subscribes to two of them does its work twice.
 *
 * MEASURED, at `c0cb79e0e`, by `scripts/plan-20260912/p3-wake-burst-census.mjs`
 * (`_build/plan-20260912/p3/wake-burst-census.json`):
 *
 *   15 wake-trigger registration sites, 11 of which reach the network, in 5
 *   files. Two of them register the SAME handler for several events, so one
 *   wake cost 3 redundant network calls beyond one per handler:
 *   `CodevalancheAppIconBadge.tsx:103-105` fires `markVisible` three times
 *   (`focus` + `focusin` + `visibilitychange`), and
 *   `CodevalancheStudioConversationRow.tsx:144-145` fires `handleFocus` twice —
 *   each call a conversation PATCH followed by `router.refresh()`, which
 *   re-renders the whole `/studio` document that lane L3 measured at ~190 ms
 *   plus ~145 ms of file tree. And 14 polling loops that reach the network, 12
 *   of which have no visibility gate anywhere in their file, all of whose
 *   timers come due at once on the resume.
 *
 * WHY A CEILING AND NOT ONLY COALESCING. The packaged shell serves the renderer
 * over loopback HTTP/1.1, so the browser opens at most six connections to that
 * origin. This product has already lost that race once: on 2026-08-31 the
 * automations surface issued 33 requests every 3 s, each taking 45 s, and
 * saturated all six — every other request in the application queued behind
 * them. A resume that dispatches eleven immediate reads while twelve ungated
 * intervals come due is the same shape of hazard, so optional wake work is
 * admitted a few at a time.
 *
 * WHAT THIS IS NOT. It is not a scheduler, it does not retry, it does not know
 * what a probe is for, and it never runs anything on its own: a caller that
 * wants work done on a wake asks for it, and a caller whose work is mandatory
 * says so and is never queued. The session read is the one such caller — every
 * other recovery depends on knowing who is signed in, so making it wait behind
 * a provider catalogue would invert the dependency.
 */

/**
 * The events a resume delivers. `pageshow` is included because a page restored
 * from the back/forward cache gets it INSTEAD of `visibilitychange`.
 *
 * `focusin` IS DELIBERATELY NOT HERE, and leaving it out is the whole difference
 * between a wake signal and a click counter. It fires on every focus move INSIDE
 * the document — every click into a text field, every Tab between controls — so
 * a shared signal that treated it as a wake would have every subscriber
 * re-reading while somebody typed: up to one session read, one unread GET and
 * one conversation PATCH per 400 ms of ordinary use. The badge surface did
 * listen for it (`CodevalancheAppIconBadge.tsx`), scoped to its own already-
 * latched handler; promoting that to everybody's trigger would have been a much
 * worse regression than the three redundant calls this lane set out to remove.
 * The window regaining focus is `focus`; becoming visible is `visibilitychange`.
 */
export const CODEVALANCHE_WAKE_EVENTS = ["visibilitychange", "online", "focus", "pageshow"] as const

/**
 * How long after the first event of a wake the rest of the burst is treated as
 * the same wake.
 *
 * Windows delivers the three events of a resume within a few milliseconds of
 * each other; a user alt-tabbing back and then clicking is two intents seconds
 * apart. 400 ms separates those two without making a deliberate second look
 * feel ignored — and a caller that needs "right now regardless" calls its own
 * loader directly, which this module does not prevent.
 */
export const CODEVALANCHE_WAKE_COALESCE_MS = 400

/**
 * How many OPTIONAL wake tasks may be in flight at once.
 *
 * Four, against the browser's six connections to the shell's origin: one slot
 * stays free for the session read (which is never queued here) and one for
 * whatever the user does with their hands in the seconds after a resume. A
 * bigger number is not an optimisation — the work is the same work, and the
 * queue drains at the speed the requests finish either way.
 */
export const CODEVALANCHE_WAKE_ADMISSION = 4

/**
 * The longest a single task may hold a slot before it is CANCELLED.
 *
 * Two things go wrong without a deadline, and they need different answers. A
 * probe whose promise never settles — a fetch against a half-open socket after a
 * resume is exactly the shape — holds its slot for the life of the window, and
 * four of them stop every later wake's optional work. Nothing reports it,
 * because a queue that is not draining looks like a queue with nothing in it.
 *
 * THE FIRST VERSION OF THIS ANSWERED IT WRONG, AND THE OWNER'S REVIEW CAUGHT IT.
 * The deadline released the slot and left the work running, which made
 * `CODEVALANCHE_WAKE_ADMISSION` a bound on how many operations a wake STARTS
 * rather than on how many are running: four expired probes handed their slots to
 * four more while all eight kept talking to the loopback origin the ceiling
 * exists to protect. Measured on the fake operation in
 * `tests/codevalanche-wake-probe-burst.test.mts`: eight concurrent against a
 * declared four. The saturation the constant above cites from 2026-08-31,
 * arriving through the door the ceiling was supposed to close.
 *
 * So the deadline CANCELS. Every admitted task is handed an `AbortSignal`, the
 * deadline aborts it, and the slot comes back when the task actually settles —
 * which a task that passes its signal into its own `fetch` then does. A slot is
 * never handed on while the work it was holding is still in flight.
 *
 * Twenty seconds is past the session read's own deadline
 * (`CODEVALANCHE_SESSION_READ_DEADLINE_MS`, 15 s), so work that is merely slow
 * is never cut short by it.
 */
export const CODEVALANCHE_WAKE_SLOT_MAX_MS = 20_000

/**
 * How long after the abort a task still has to settle before its slot is taken
 * back by force.
 *
 * Cancelling is the contract, but this module cannot enforce it inside somebody
 * else's callback: a task that takes the signal and ignores it would hold its
 * slot forever, and we would be back to a queue that never drains. So the abort
 * is followed by a bounded grace and then a force-release that is COUNTED
 * (`forcedReleases`). Being silent is the one thing it must not be.
 *
 * A second is generous for a `fetch` that has already been aborted — the
 * rejection is on the next microtask — and short enough that a misbehaving
 * surface does not gate the window for perceptible time.
 */
const CODEVALANCHE_WAKE_ABORT_GRACE_MS = 1_000

/**
 * A listener is handed the wake's reason and an `AbortSignal`, and an OPTIONAL
 * one that returns a promise holds its admission slot until it settles.
 *
 * Both halves are load-bearing. A listener whose promise is discarded releases
 * its slot immediately, so four slots admit everything; a listener that ignores
 * its `signal` keeps its operation running after the slot deadline, so the
 * ceiling stops bounding concurrency. Pass the signal into the request.
 */
export type CodevalancheWakeListener = (
  info: { readonly reason: string; readonly signal: AbortSignal },
) => unknown

export type CodevalancheWakeSubscription = {
  /** Mandatory work runs on every wake and is never queued behind a probe. */
  readonly priority?: "session" | "optional"
}

type WakeState = {
  listeners: Map<CodevalancheWakeListener, "session" | "optional">
  visibility: Set<() => void>
  visibilityFailures: number
  attached: Map<string, () => void>
  /** The coalescing latch: the timestamp of the wake currently being served. */
  lastWakeAtMs: number
  lastReason: string
  running: number
  queue: (() => void)[]
  /** Counted so a test can assert coalescing rather than infer it. */
  wakes: number
  events: number
  admitted: number
  queued: number
  slotTimeouts: number
  aborted: number
  forcedReleases: number
  /** Controllers of tasks that have been handed a signal and have not finished. */
  live: Set<AbortController>
}

type WakeGlobal = typeof globalThis & { __codevalancheWakeSignal?: WakeState | undefined }

function state(): WakeState {
  const host = globalThis as WakeGlobal
  return host.__codevalancheWakeSignal ??= {
    listeners: new Map(),
    visibility: new Set(),
    visibilityFailures: 0,
    attached: new Map(),
    lastWakeAtMs: Number.NEGATIVE_INFINITY,
    lastReason: "",
    running: 0,
    queue: [],
    wakes: 0,
    events: 0,
    admitted: 0,
    queued: 0,
    slotTimeouts: 0,
    aborted: 0,
    forcedReleases: 0,
    live: new Set(),
  }
}

/**
 * Declares a wake. Exported because the native shell may learn of a resume
 * before any DOM event arrives, and because the tests drive the timeline
 * directly rather than through the browser's event loop.
 *
 * The first event of a burst wins the reason, so a caller that logs it sees
 * what actually woke the application rather than whichever event happened to
 * arrive last.
 */
export function announceCodevalancheWake(reason: string): void {
  const store = state()
  store.events += 1
  const nowMs = Date.now()
  // A clock that moved BACKWARDS (an NTP correction in the first seconds after
  // a resume is exactly when that happens) must not make the latch look like it
  // is in the future forever, so a negative gap counts as a new wake.
  const gap = nowMs - store.lastWakeAtMs
  if (gap >= 0 && gap < CODEVALANCHE_WAKE_COALESCE_MS) return
  store.lastWakeAtMs = nowMs
  store.lastReason = reason
  store.wakes += 1
  // Mandatory first, in registration order, then the optional ones through the
  // admission gate. Snapshotted because a listener may unsubscribe from inside
  // its own callback.
  const entries = [...store.listeners.entries()]
  for (const [listener, priority] of entries) {
    if (priority !== "session") continue
    // A mandatory listener takes no ceiling slot — every other recovery depends
    // on knowing who is signed in — but it is handed a signal on the same
    // deadline, so the plumbing is uniform and a mandatory read that hangs is
    // cancelled too rather than being the one exception nobody bounded. In
    // practice the session store's own 15 s deadline fires first; this is the
    // backstop behind it, not a second timeout competing with it.
    const controller = new AbortController()
    store.live.add(controller)
    const deadline = setTimeout(() => {
      store.slotTimeouts += 1
      store.aborted += 1
      controller.abort(new DOMException("Codevalanche wake slot expired", "TimeoutError"))
    }, CODEVALANCHE_WAKE_SLOT_MAX_MS)
    deadline.unref?.()
    const done = () => { clearTimeout(deadline); store.live.delete(controller) }
    try {
      const result = listener({ reason, signal: controller.signal })
      if (result instanceof Promise) result.then(done, done)
      else done()
    } catch {
      // One surface's failure is not the wake's.
      done()
    }
  }
  for (const [listener, priority] of entries) {
    if (priority === "session") continue
    void admitCodevalancheWakeTask((signal) => listener({ reason, signal }))
  }
}

/**
 * Runs `task` under the admission ceiling, handing it an `AbortSignal`. Returns
 * a promise that settles when the task has finished, so a caller that needs to
 * know can await it; a caller that does not may ignore it.
 *
 * THE SLOT COMES BACK WHEN THE WORK STOPS, NOT WHEN A TIMER SAYS SO. That is the
 * whole correction from the owner's review (see
 * `CODEVALANCHE_WAKE_SLOT_MAX_MS`): the deadline aborts the signal, the task's
 * own request rejects, its promise settles, and only then is the next task
 * admitted. A slot is never handed on while the operation it was holding is
 * still in flight, so the ceiling bounds CONCURRENCY and not merely starts.
 *
 * A task that throws releases its slot at once: a queue that one failing probe
 * can block is worse than no queue at all.
 */
export function admitCodevalancheWakeTask(
  task: (signal: AbortSignal) => unknown,
  options: { readonly slotMs?: number; readonly abortGraceMs?: number } = {},
): Promise<void> {
  const store = state()
  const slotMs = options.slotMs ?? CODEVALANCHE_WAKE_SLOT_MAX_MS
  const abortGraceMs = options.abortGraceMs ?? CODEVALANCHE_WAKE_ABORT_GRACE_MS
  return new Promise<void>((resolve) => {
    const run = () => {
      store.running += 1
      store.admitted += 1
      const controller = new AbortController()
      store.live.add(controller)
      let settled: Promise<unknown> | null = null
      try {
        const result = task(controller.signal)
        settled = result instanceof Promise ? result : null
      } catch { /* released below */ }
      let released = false
      let deadline: ReturnType<typeof setTimeout> | null = null
      let grace: ReturnType<typeof setTimeout> | null = null
      const release = () => {
        if (released) return
        released = true
        if (deadline !== null) clearTimeout(deadline)
        if (grace !== null) clearTimeout(grace)
        store.live.delete(controller)
        store.running -= 1
        resolve()
        const next = store.queue.shift()
        if (next) next()
      }
      if (settled) {
        settled.then(release, release)
        deadline = setTimeout(() => {
          store.slotTimeouts += 1
          store.aborted += 1
          // Cancel the operation. A task that passes this signal into its own
          // request settles on the next microtask and releases the slot itself.
          controller.abort(new DOMException("Codevalanche wake slot expired", "TimeoutError"))
          // The backstop, for a task that took the signal and ignored it. See
          // CODEVALANCHE_WAKE_ABORT_GRACE_MS: counted, never silent.
          grace = setTimeout(() => {
            if (released) return
            store.forcedReleases += 1
            release()
          }, abortGraceMs)
          grace.unref?.()
        }, slotMs)
        deadline.unref?.()
      } else {
        // Nothing to wait for, so nothing to cancel: the task was synchronous
        // (or threw). Its slot is free immediately.
        release()
      }
    }
    if (store.running < CODEVALANCHE_WAKE_ADMISSION) run()
    else { store.queued += 1; store.queue.push(run) }
  })
}

/**
 * Subscribes to the coalesced wake. The FIRST subscriber attaches the DOM
 * listeners; the LAST one to leave removes them, so a document with no
 * consumers registers nothing.
 *
 * `visibilitychange` is filtered here rather than in every caller: going to
 * HIDDEN is the opposite of a wake, and a surface that treated it as one was
 * doing its work when nobody was looking.
 */
export function subscribeToCodevalancheWake(
  listener: CodevalancheWakeListener,
  subscription: CodevalancheWakeSubscription = {},
): () => void {
  const store = state()
  store.listeners.set(listener, subscription.priority ?? "optional")
  if (store.listeners.size === 1) syncSubscriptions(store)
  return () => {
    if (store.listeners.delete(listener) && !store.listeners.size) syncSubscriptions(store)
  }
}

/** Share the document listener, including hides and returns inside a coalesced wake. */
export function subscribeToCodevalancheVisibility(listener: () => void): () => void {
  const store = state()
  store.visibility.add(listener)
  if (store.visibility.size === 1) syncSubscriptions(store)
  return () => {
    if (store.visibility.delete(listener) && !store.visibility.size) syncSubscriptions(store)
  }
}

function syncSubscriptions(store: WakeState): void {
  if (typeof window === "undefined") return
  for (const event of CODEVALANCHE_WAKE_EVENTS) {
    const needed = store.listeners.size > 0 || (event === "visibilitychange" && store.visibility.size > 0)
    if (!needed) {
      store.attached.get(event)?.()
      store.attached.delete(event)
      continue
    }
    if (store.attached.has(event)) continue
    const target: EventTarget | null = event === "visibilitychange"
      ? (typeof document === "undefined" ? null : document)
      : window
    if (!target) continue
    const handler: EventListener = () => {
      if (event === "visibilitychange") {
        for (const notify of [...store.visibility]) {
          if (!store.visibility.has(notify)) continue
          try {
            notify()
          } catch {
            // Keep the remaining rows active without retaining exception data.
            store.visibilityFailures += 1
          }
        }
        if (document.visibilityState !== "visible") return
      }
      if (store.listeners.size) announceCodevalancheWake(event)
    }
    target.addEventListener(event, handler)
    store.attached.set(event, () => target.removeEventListener(event, handler))
  }
}

/** What the last wake cost. For the census test and the lane's evidence. */
export function readCodevalancheWakeSignalStats(): {
  readonly wakes: number
  readonly events: number
  readonly admitted: number
  readonly queued: number
  readonly running: number
  readonly listeners: number
  readonly slotTimeouts: number
  readonly aborted: number
  readonly forcedReleases: number
  readonly visibilityFailures: number
  readonly lastReason: string
} {
  const store = state()
  return {
    wakes: store.wakes,
    events: store.events,
    admitted: store.admitted,
    queued: store.queued,
    running: store.running,
    listeners: store.listeners.size,
    slotTimeouts: store.slotTimeouts,
    aborted: store.aborted,
    forcedReleases: store.forcedReleases,
    visibilityFailures: store.visibilityFailures,
    lastReason: store.lastReason,
  }
}

/**
 * Cancels every signal handed out and not yet finished, exactly as each slot's
 * own deadline would.
 *
 * A TEST SEAM, and the only honest one available: the controllers belong to this
 * module, and a suite that wants to prove a subscriber actually stops its request
 * when its slot expires cannot reach them, nor wait out
 * `CODEVALANCHE_WAKE_SLOT_MAX_MS` to find out. It counts nothing and is not part
 * of any wake path.
 */
export function abortCodevalancheWakeSlotsForTesting(): number {
  const store = state()
  const live = [...store.live]
  store.live.clear()
  for (const controller of live) {
    controller.abort(new DOMException("Codevalanche wake slot expired", "TimeoutError"))
  }
  return live.length
}

/** Tests and the dev harness only. */
export function resetCodevalancheWakeSignalForTesting(): void {
  const host = globalThis as WakeGlobal
  for (const detach of host.__codevalancheWakeSignal?.attached.values() ?? []) detach()
  host.__codevalancheWakeSignal = undefined
}
