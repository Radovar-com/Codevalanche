export type BrowserTimerRuntime = {
  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>
  clearTimeout(handle: ReturnType<typeof setTimeout>): void
}

export function scheduleCancellableBrowserTimeout(
  callback: () => void,
  delayMs: number,
  runtime: BrowserTimerRuntime = globalThis,
) {
  const handle = runtime.setTimeout(callback, delayMs)
  let active = true
  return () => {
    if (!active) return
    active = false
    runtime.clearTimeout(handle)
  }
}

/**
 * Starts immediately, then schedules the next attempt only after the current
 * async task has settled. This keeps slow network polls strictly serialized.
 */
export function startCompletionScheduledBrowserPoll(
  task: () => void | Promise<void>,
  delayMs: number,
  runtime: BrowserTimerRuntime = globalThis,
) {
  let cancelled = false
  let cancelTimer: (() => void) | null = null

  const poll = async () => {
    try {
      await task()
    } catch {
      // Poll tasks are best-effort. A later attempt may recover.
    }
    if (cancelled) return
    cancelTimer = scheduleCancellableBrowserTimeout(() => {
      cancelTimer = null
      void poll()
    }, delayMs, runtime)
  }

  void poll()
  return () => {
    if (cancelled) return
    cancelled = true
    cancelTimer?.()
    cancelTimer = null
  }
}

/** The page's own answer to "is anyone looking?"; injected so tests need no DOM. */
export type BrowserVisibilitySource = {
  readonly visibilityState: string
  addEventListener(type: "visibilitychange", listener: () => void): void
  removeEventListener(type: "visibilitychange", listener: () => void): void
}

export function readBrowserVisibilitySource(): BrowserVisibilitySource | null {
  return typeof document === "undefined" ? null : document
}

/**
 * D3 (owner's idle census, 12 Oct 2026): the same serialized poll, but a
 * window nobody looks at asks nothing.
 *
 * - STOP CONDITIONS: the returned cancel; and while the document is hidden an
 *   attempt that comes due does not run and arms no next timer — the poll
 *   parks.
 * - ON THE WAY BACK: when the document is visible again a parked poll runs ONE
 *   attempt at once (the returning reader sees current data), then keeps its
 *   cadence. A poll that did not park simply keeps its timer.
 * - IDLE COST while hidden: zero requests and zero pending timers; one `visibilitychange` listener for the life of the poll.
 */
export function startVisibleCompletionScheduledBrowserPoll(
  task: () => void | Promise<void>,
  delayMs: number,
  options: {
    readonly runtime?: BrowserTimerRuntime
    readonly visibility?: BrowserVisibilitySource | null
  } = {},
) {
  const runtime = options.runtime ?? globalThis
  const visibility = options.visibility === undefined ? readBrowserVisibilitySource() : options.visibility
  const hidden = () => visibility?.visibilityState === "hidden"
  let cancelled = false
  let parked = false
  let inFlight = false
  let cancelTimer: (() => void) | null = null

  const poll = async () => {
    if (cancelled || inFlight) return
    if (hidden()) {
      parked = true
      return
    }
    inFlight = true
    try {
      await task()
    } catch {
      // Poll tasks are best-effort. A later attempt may recover.
    } finally {
      inFlight = false
    }
    if (cancelled) return
    if (hidden()) {
      parked = true
      return
    }
    parked = false
    cancelTimer = scheduleCancellableBrowserTimeout(() => {
      cancelTimer = null
      void poll()
    }, delayMs, runtime)
  }
  const onVisibilityChange = () => {
    if (cancelled) return
    if (hidden()) {
      cancelTimer?.()
      cancelTimer = null
      parked = true
      return
    }
    if (!parked || inFlight) return
    parked = false
    void poll()
  }

  visibility?.addEventListener("visibilitychange", onVisibilityChange)
  void poll()
  return () => {
    if (cancelled) return
    cancelled = true
    cancelTimer?.()
    cancelTimer = null
    visibility?.removeEventListener("visibilitychange", onVisibilityChange)
  }
}
