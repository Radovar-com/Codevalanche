/**
 * WHAT THE APPLICATION UPDATE STATE IS, FOR EVERY SURFACE THAT SHOWS IT - lot
 * D18, case H26 (mandate 12.5, the "Orca updater" row).
 *
 * THE GAP THIS FILLS. The sidebar notice and the Settings Updates card each
 * polled the update route on their own timer and each kept the answer in its
 * own component state, and the About preference read it a third time at mount.
 * One machine fact, three copies. Pressing Download in one surface left the
 * other showing the world before the command until its own next tick, and -
 * because each loop published its answer unconditionally - a read that was
 * already in flight when the command answered landed afterwards and put the
 * OLDER world back, transfer bytes included. That last one is the failure the
 * mandate names in the upstream it points at.
 *
 * MONOTONIC BY OBSERVATION TICKET, the same rule lot D9 uses for the models
 * authority and for the same reason: the update state carries no version of its
 * own that the renderer may order two answers by. What is always true on this
 * side is the order the observations were STARTED in, so every read takes a
 * ticket before it is issued, a command result takes one at the moment it
 * answers, and a lower ticket never overwrites a higher one. A slow read
 * describing an older world is dropped rather than rendered.
 *
 * ONE TIMER, MANY INTERESTS. A surface does not poll; it declares an INTEREST
 * with the cadence it needs, and the owner runs one loop at the shortest
 * cadence any live interest asked for. The two policies that already existed
 * are preserved exactly, because they stay where they were: the sidebar asks
 * for 500 ms while bytes move and 5 s otherwise, and the Settings card holds an
 * interest only while `decideCodevalancheDesktopSettingsObservation` says
 * something consumes it - work in flight outranks a hidden tab, a hidden tab
 * with no transfer holds no interest at all. With nobody interested there is no
 * timer and the machine is asked nothing.
 *
 * WHAT THIS OWNER IS NOT. It does not decide anything about updates: what may
 * be downloaded, when, and with whose consent stays with
 * `codevalancheDesktopAppUpdateLifecycle.ts` and the route behind it. This is
 * where the ANSWER is kept, not where policy lives.
 *
 * NO TRANSPORT IMPORT ON PURPOSE. The read function is handed in by the first
 * surface that asks for the shared owner. That keeps this module free of
 * anything but types, which is what lets the mounted browser harnesses compile
 * it as-is beside the components they drive.
 */

import type { CodevalancheDesktopUpdateState } from "../codevalancheDesktopUpdateUiContract.ts"
import { createNotificationUpdateOwner } from "../notifications/notificationUpdateOwner.ts"

export type CodevalancheDesktopUpdateSnapshot = {
  /** The ticket of the observation that produced this snapshot. Only increases. */
  readonly readSeq: number
  readonly observedAtMs: number
  /** Whether this answer came from a poll or from the command the user pressed. */
  readonly source: "read" | "command"
  readonly state: CodevalancheDesktopUpdateState
}

export type CodevalancheDesktopUpdateObservation = {
  /** The cadence this surface needs from now on. Cheap; call it on every answer. */
  setIntervalMs: (intervalMs: number) => void
  /** This surface stops consuming. When the last one goes, so does the timer. */
  release: () => void
}

export type CodevalancheDesktopUpdateStateOwner = {
  snapshot: () => CodevalancheDesktopUpdateSnapshot | null
  subscribe: (listener: (snapshot: CodevalancheDesktopUpdateSnapshot) => void) => () => void
  observe: (input: { readonly intervalMs: number }) => CodevalancheDesktopUpdateObservation
  /** The answer a command returned. Newer than every read already in flight. */
  publishCommandResult: (state: CodevalancheDesktopUpdateState) => void
  /** One read now, shared with any read already in flight. */
  refreshNow: () => Promise<void>
}

/** The floor a surface's cadence is held to, so a bug cannot busy-poll the route. */
const CODEVALANCHE_DESKTOP_UPDATE_MINIMUM_INTERVAL_MS = 250

export function mergeCodevalancheDesktopUpdateSnapshot(
  current: CodevalancheDesktopUpdateSnapshot | null,
  incoming: CodevalancheDesktopUpdateSnapshot,
): CodevalancheDesktopUpdateSnapshot {
  if (current && incoming.readSeq <= current.readSeq) return current
  return incoming
}

export function createCodevalancheDesktopUpdateStateOwner(input: {
  readonly readState: () => Promise<CodevalancheDesktopUpdateState>
  readonly now?: () => number
  readonly schedule?: (fire: () => void, delayMs: number) => unknown
  readonly cancel?: (handle: unknown) => void
}): CodevalancheDesktopUpdateStateOwner {
  const now = input.now ?? Date.now
  const schedule = input.schedule ?? ((fire, delayMs) => setTimeout(fire, delayMs))
  const cancel = input.cancel ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))

  let latest: CodevalancheDesktopUpdateSnapshot | null = null
  let nextReadSeq = 0
  const listeners = new Set<(snapshot: CodevalancheDesktopUpdateSnapshot) => void>()
  const interests = new Set<{ intervalMs: number }>()
  let timer: unknown = null
  let armedIntervalMs = 0
  let pendingRead: Promise<void> | null = null

  function publish(snapshot: CodevalancheDesktopUpdateSnapshot): void {
    const merged = mergeCodevalancheDesktopUpdateSnapshot(latest, snapshot)
    if (merged === latest) return
    latest = merged
    for (const listener of listeners) listener(merged)
  }

  function shortestIntervalMs(): number {
    let shortest = Number.POSITIVE_INFINITY
    for (const interest of interests) shortest = Math.min(shortest, interest.intervalMs)
    return shortest
  }

  /**
   * Arm, re-arm or disarm the single loop so it matches what is being asked for
   * right now. Re-arming only when the cadence actually changed keeps a surface
   * that republishes the same interval on every answer from resetting the clock
   * forever and never ticking.
   */
  function reschedule(): void {
    const intervalMs = shortestIntervalMs()
    if (!Number.isFinite(intervalMs)) {
      if (timer !== null) cancel(timer)
      timer = null
      armedIntervalMs = 0
      return
    }
    const bounded = Math.max(CODEVALANCHE_DESKTOP_UPDATE_MINIMUM_INTERVAL_MS, intervalMs)
    if (timer !== null && armedIntervalMs === bounded) return
    if (timer !== null) cancel(timer)
    armedIntervalMs = bounded
    timer = schedule(() => {
      timer = null
      armedIntervalMs = 0
      void runRead().finally(() => {
        if (interests.size > 0) reschedule()
      })
    }, bounded)
  }

  function runRead(): Promise<void> {
    if (pendingRead) return pendingRead
    const readSeq = (nextReadSeq += 1)
    const tracked: Promise<void> = (async () => {
      const state = await input.readState()
      publish({ readSeq, observedAtMs: now(), source: "read", state })
    })().finally(() => {
      if (pendingRead === tracked) pendingRead = null
    })
    pendingRead = tracked
    return tracked
  }

  return {
    snapshot: () => latest,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    observe(observation) {
      const interest = { intervalMs: observation.intervalMs }
      interests.add(interest)
      reschedule()
      return {
        setIntervalMs(intervalMs) {
          if (!interests.has(interest)) return
          if (interest.intervalMs === intervalMs) return
          interest.intervalMs = intervalMs
          reschedule()
        },
        release() {
          if (!interests.delete(interest)) return
          reschedule()
        },
      }
    },
    publishCommandResult(state) {
      // The ticket is taken HERE, not when the command was sent: the user's
      // command is the newest thing known about this machine, so it outranks
      // every read that was already on its way.
      publish({ readSeq: (nextReadSeq += 1), observedAtMs: now(), source: "command", state })
    },
    refreshNow: runRead,
  }
}

let sharedOwner: CodevalancheDesktopUpdateStateOwner | null = null

/**
 * The one owner this renderer process has. The first surface to ask supplies
 * the read function; later callers get the same object and their argument is
 * ignored, which is the point - a second reader is the defect.
 */
export function getCodevalancheDesktopUpdateStateOwner(
  readState: () => Promise<CodevalancheDesktopUpdateState>,
): CodevalancheDesktopUpdateStateOwner {
  sharedOwner ??= createNotificationUpdateOwner({ factory: createCodevalancheDesktopUpdateStateOwner, readState })
  return sharedOwner
}

/** Test seam: the next caller builds a fresh owner. */
export function __resetCodevalancheDesktopUpdateStateOwnerForTests(): void {
  sharedOwner = null
}
