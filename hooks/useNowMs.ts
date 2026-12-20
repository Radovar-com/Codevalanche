"use client"

import { useCallback, useRef, useSyncExternalStore } from "react"

// Relative + explicit extension on purpose: these bindings are exercised
// directly under `node --test`, which does not resolve the `@/` alias.
import {
  DEFAULT_CLOCK_RESOLUTION_MS,
  getSharedClock,
} from "../lib/ui/sharedClock.ts"

export type UseNowMsOptions = {
  /**
   * Defaults to `true`. When `false` the component holds NO subscription and
   * the returned timestamp is frozen at the moment it was disabled.
   *
   * This exists because hooks cannot be called conditionally, and the shared
   * clock's whole point is that the timer STOPS when the refcount reaches
   * zero. A surface that only shows a live duration while a run is in flight
   * must therefore be able to drop its subscription without unmounting —
   * otherwise every mounted consumer would pin the app's 1s timer awake
   * forever and defeat the primitive it is adopting.
   */
  enabled?: boolean
}

const NO_SUBSCRIPTION = () => {}

/**
 * Subscribes to the ONE shared clock for the given resolution (V-272) and
 * returns the current timestamp in milliseconds.
 *
 * Ten components calling `useNowMs(1000)` share a single timer and tick in
 * phase, instead of ten independent intervals firing on ten phases. When the
 * last consumer unmounts (or disables itself) the timer is cleared; the next
 * subscribe restarts it.
 *
 * ```ts
 * const nowMs = useNowMs()                             // 1s tick
 * const nowMs = useNowMs(60_000)                       // 1min tick, separate clock
 * const nowMs = useNowMs(1000, { enabled: isRunning }) // ticks only while running
 * ```
 *
 * SSR note: `getServerSnapshotMs` is fixed at clock-creation time so a server
 * render is internally consistent. It is NOT the client's clock — surfaces
 * where the first painted frame matters should render a neutral placeholder
 * until mounted rather than a server-computed relative time.
 *
 * All ticker logic lives in `lib/ui/sharedClock.ts`; this file is only the
 * React binding.
 */
export function useNowMs(
  resolutionMs: number = DEFAULT_CLOCK_RESOLUTION_MS,
  options?: UseNowMsOptions,
): number {
  const enabled = options?.enabled !== false
  const clock = getSharedClock(resolutionMs)

  // While disabled the hook returns a value that must NEVER move: an
  // unsubscribed `useSyncExternalStore` whose snapshot kept advancing would
  // fail React's render/commit consistency check and re-render in a loop.
  // The freeze is taken ONCE per enabled->disabled transition, so a paused
  // surface shows the age it had when it paused rather than a stale tick the
  // stopped clock happened to leave behind.
  const frozenRef = useRef<number | null>(null)
  if (enabled) {
    frozenRef.current = null
  } else if (frozenRef.current === null) {
    frozenRef.current = Date.now()
  }
  const frozenMs = frozenRef.current

  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      enabled ? clock.subscribe(onStoreChange) : NO_SUBSCRIPTION,
    [clock, enabled],
  )

  const getSnapshot = useCallback(
    () => (frozenMs === null ? clock.getSnapshotMs() : frozenMs),
    [clock, frozenMs],
  )

  const getServerSnapshot = useCallback(
    () => (frozenMs === null ? clock.getServerSnapshotMs() : frozenMs),
    [clock, frozenMs],
  )

  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
}
