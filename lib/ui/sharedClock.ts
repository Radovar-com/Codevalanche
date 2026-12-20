import { readBrowserVisibilitySource, type BrowserVisibilitySource } from "./browserTimer.ts"

/**
 * One shared clock tick for the whole app (V-272).
 *
 * Every "3s ago" label, elapsed-time counter and countdown pill that owns its
 * own `setInterval` costs one timer per mounted component, and each of those
 * timers wakes the renderer on its own phase — N timers, N uncoordinated
 * re-render storms, and N chances to leak on unmount.
 *
 * This module is the PURE core: subscribe / tick / unsubscribe with subscriber
 * refcounting. The React binding lives in `hooks/useNowMs.ts`, so the core is
 * testable under `node --test` with an injected runtime and no renderer.
 *
 * Two properties this file exists to guarantee:
 *
 * 1. REFCOUNT REACHES ZERO ⇒ THE TIMER IS CLEARED. The last unsubscribe stops
 *    the ticker; a later subscribe restarts it. Without this the ticker keeps
 *    firing forever after the last consumer unmounts — a leaked interval that
 *    holds the whole closure graph alive and wakes the app on an empty
 *    listener set. This is the drilled invariant.
 *
 * 2. NO DRIFT ACCUMULATION. Ticks are scheduled against an ABSOLUTE deadline
 *    (`anchor + n * resolution`), not by re-adding `resolution` after each
 *    late callback. A callback that lands 150ms late shortens the next delay
 *    by 150ms instead of pushing every future tick 150ms further out.
 */

export const DEFAULT_CLOCK_RESOLUTION_MS = 1000

/** Opaque timer handle — the runtime that produced it is the only thing that reads it. */
export type SharedClockTimerHandle = unknown

export type SharedClockRuntime = {
  now(): number
  setTimeout(callback: () => void, delayMs: number): SharedClockTimerHandle
  clearTimeout(handle: SharedClockTimerHandle): void
}

type SharedClockListener = (nowMs: number) => void

export type SharedClock = {
  readonly resolutionMs: number
  /** Registers a listener; returns an idempotent unsubscribe. */
  subscribe(listener: SharedClockListener): () => void
  /** Latest published timestamp. Stable between ticks (safe for useSyncExternalStore). */
  getSnapshotMs(): number
  /** Fixed value for server rendering — never advances. */
  getServerSnapshotMs(): number
  subscriberCount(): number
  /** True while a tick is scheduled. False means no timer is outstanding. */
  isRunning(): boolean
}

const DEFAULT_SHARED_CLOCK_RUNTIME: SharedClockRuntime = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>)
  },
}

export type CreateSharedClockOptions = {
  resolutionMs?: number
  runtime?: SharedClockRuntime
  visibility?: BrowserVisibilitySource | null
}

function normalizeResolutionMs(value: number): number {
  if (!Number.isFinite(value) || value < 1) {
    throw new TypeError(
      `Shared clock resolutionMs must be a finite number >= 1, received ${String(value)}.`,
    )
  }
  return Math.floor(value)
}

export function createSharedClock(
  options: CreateSharedClockOptions = {},
): SharedClock {
  const resolutionMs = normalizeResolutionMs(
    options.resolutionMs ?? DEFAULT_CLOCK_RESOLUTION_MS,
  )
  const runtime = options.runtime ?? DEFAULT_SHARED_CLOCK_RUNTIME
  const visibility = options.visibility === undefined ? readBrowserVisibilitySource() : options.visibility
  const hidden = () => visibility?.visibilityState === "hidden"

  const listeners = new Set<SharedClockListener>()
  const createdAtMs = runtime.now()
  let snapshotMs = createdAtMs
  let handle: SharedClockTimerHandle | null = null
  let anchorMs = createdAtMs
  let scheduledTicks = 0
  let lastScheduledAtMs = createdAtMs

  function schedule(): void {
    const nowMs = runtime.now()
    // Epoch corrections must not leave the clock waiting for the old wall time.
    if (nowMs < lastScheduledAtMs || nowMs < snapshotMs) {
      anchorMs = nowMs
      scheduledTicks = 0
    }
    lastScheduledAtMs = nowMs
    // Display ticks publish the present, so missed periods carry no information.
    // Keep the anchor grid for ordinary jitter and skip directly to its future.
    scheduledTicks = Math.max(
      scheduledTicks + 1,
      Math.floor((nowMs - anchorMs) / resolutionMs) + 1,
    )
    const deadlineMs = anchorMs + scheduledTicks * resolutionMs
    const delayMs = Math.max(0, deadlineMs - nowMs)
    handle = runtime.setTimeout(onTick, delayMs)
  }

  function onTick(): void {
    handle = null
    snapshotMs = runtime.now()
    // Snapshot the set: a listener may unsubscribe (or subscribe) during notify.
    for (const listener of [...listeners]) {
      try {
        listener(snapshotMs)
      } catch {
        // One bad consumer must not stop the clock for every other consumer.
      }
    }
    if (listeners.size > 0 && handle === null && !hidden()) schedule()
  }

  function start(): void {
    anchorMs = runtime.now()
    snapshotMs = anchorMs
    scheduledTicks = 0
    if (!hidden()) schedule()
  }

  function onVisibilityChange(): void {
    if (hidden()) stop()
    else if (listeners.size > 0 && handle === null) {
      anchorMs = runtime.now()
      scheduledTicks = 0
      onTick()
    }
  }

  function stop(): void {
    if (handle !== null) {
      runtime.clearTimeout(handle)
      handle = null
    }
    scheduledTicks = 0
  }

  return {
    resolutionMs,
    subscribe(listener: SharedClockListener): () => void {
      const subscription: SharedClockListener = (nowMs) => listener(nowMs)
      listeners.add(subscription)
      if (listeners.size === 1) {
        visibility?.addEventListener("visibilitychange", onVisibilityChange)
        start()
      }
      let active = true
      return () => {
        if (!active) return
        active = false
        listeners.delete(subscription)
        if (listeners.size === 0) {
          stop()
          visibility?.removeEventListener("visibilitychange", onVisibilityChange)
        }
      }
    },
    getSnapshotMs(): number {
      return snapshotMs
    },
    getServerSnapshotMs(): number {
      return createdAtMs
    },
    subscriberCount(): number {
      return listeners.size
    },
    isRunning(): boolean {
      return handle !== null
    },
  }
}

/**
 * Module-level registry: ONE clock per resolution for the entire app. Two
 * components asking for a 1s tick share a single timer and tick in phase.
 */
const SHARED_CLOCKS = new Map<number, SharedClock>()

export function getSharedClock(
  resolutionMs: number = DEFAULT_CLOCK_RESOLUTION_MS,
): SharedClock {
  const key = normalizeResolutionMs(resolutionMs)
  const existing = SHARED_CLOCKS.get(key)
  if (existing) return existing
  const created = createSharedClock({ resolutionMs: key })
  SHARED_CLOCKS.set(key, created)
  return created
}

/** Test-only escape hatch. Production code must never call this. */
export function resetSharedClockRegistry(): void {
  SHARED_CLOCKS.clear()
}
