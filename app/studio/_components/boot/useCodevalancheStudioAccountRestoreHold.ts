"use client"

import { useEffect, useLayoutEffect, useRef, useState } from "react"

import {
  CODEVALANCHE_STUDIO_ACCOUNT_RESTORE_HOLD_ID,
  decideCodevalancheStudioAccountRestoreHold,
} from "@/app/studio/_components/codevalancheStudioAccountRestoreHold"

/**
 * THE ACCOUNT-RESTORE HOLD, AS A RE-ENTRANT HOOK.
 *
 * It was an inline effect in `StudioLayoutChrome`, and the shape it had could
 * not survive its own cleanup. This is what that cost, measured on this
 * worktree's build with a real Chromium driving the packaged-shaped server
 * (`scripts/mandat-20260913/w2-boot-timeline.mjs`, 2026-09-14, warm boots):
 *
 * ```text
 *   t+98ms   the effect subscribes to accountAuth.onState and takes the hold
 *   t+98ms   getState answers `restoring`  -> restoreRunning = true
 *   t+108ms  the effect is torn down: it unsubscribes AND releases the hold
 *   t+835ms  the cover reveals (nothing is holding it any more)
 *   t+1094ms the shell publishes the settling frame — INTO NO LISTENER
 *   ...      restoreRunning stays true for the life of the process
 * ```
 *
 * `restoreRunning` stuck at true means `isCodevalancheStudioIdentityAdmitted`
 * is false forever, and three things follow, all of them observed in that run:
 *
 *   1. the model catalog — the one read fenced on admission — is NEVER
 *      requested, so `selection.authorized` and `studio.interactive` never
 *      happen;
 *   2. the first surface stays `inert` while the cover is gone, so the user
 *      sees a complete Studio that silently swallows every keystroke;
 *   3. the boot's only remaining clock is the gate's 6 s bound (12 s once a
 *      `restoring` frame has been seen), which is why the installed 0.2.7488
 *      reached `studio.interactive` at +7.14 s on a boot whose restore had
 *      finished at +1.06 s, and at +7.3 / +7.7 / +8.1 / +13.0 s on the others.
 *
 * THE OLD SHAPE, AND WHY IT COULD NOT RECOVER. The teardown set a
 * `restoreHoldReleased` ref and the effect body began with
 * `if (restoreHoldReleased.current) return`. The ref recorded an ACTION ("this
 * chrome released its hold"), and the body treated it as a FACT ("the restore
 * is over"). Those are the same thing only if the effect runs exactly once.
 *
 * So the latch here records the FACT — the shell has SETTLED the restore — and
 * nothing else writes it. A teardown releases the hold, because a holder that
 * is gone must not keep the cover up, and it un-subscribes, because its
 * listener is gone with it; it records nothing. A re-run that finds the restore
 * unsettled takes the hold again and subscribes again, and re-reads `getState`,
 * which is what closes the window the frame can be published into.
 *
 * WHAT IS DELIBERATELY UNCHANGED (D7): the hold is taken in a LAYOUT effect, so
 * it exists before the gate's own passive effect reads the register; only a
 * positive `restoring` frame holds, and an absent bridge, a refused `getState`
 * and an unrecognised frame all release at once; `restoreSeen` latches, so a
 * bound that has been stretched never shrinks back under a covering gate.
 */

/** `useLayoutEffect` warns when it runs during a server render; this does not. */
const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect

export type CodevalancheStudioAccountRestoreHoldRegister = {
  readonly hold: (id: string, kind?: "essential" | "deferred") => void
  readonly release: (id: string) => void
}

export type CodevalancheStudioAccountRestoreHoldBridge = {
  readonly getState?: () => Promise<{ ok?: boolean; state?: unknown }>
  readonly onState?: (callback: (state: unknown) => void) => (() => void)
}

export type CodevalancheStudioAccountRestoreHoldState = {
  /** A `restoring` frame has been seen at least once; latched (bound stretch). */
  readonly restoreSeen: boolean
  /** The shell is working on it RIGHT NOW. False once anything settles it. */
  readonly restoreRunning: boolean
}

export function readCodevalancheStudioAccountRestoreBridge(
  globalLike: unknown = typeof window === "undefined" ? undefined : window,
): CodevalancheStudioAccountRestoreHoldBridge | null {
  try {
    const host = (globalLike as {
      codevalancheDesktop?: { accountAuth?: CodevalancheStudioAccountRestoreHoldBridge | null } | null
    } | undefined)?.codevalancheDesktop?.accountAuth
    return host && typeof host.getState === "function" ? host : null
  } catch {
    return null
  }
}

export function useCodevalancheStudioAccountRestoreHold(input: {
  readonly register: CodevalancheStudioAccountRestoreHoldRegister
  /** Test seam. Production reads `window.codevalancheDesktop.accountAuth`. */
  readonly readBridge?: () => CodevalancheStudioAccountRestoreHoldBridge | null
}): CodevalancheStudioAccountRestoreHoldState {
  const [restoreSeen, setRestoreSeen] = useState(false)
  const [restoreRunning, setRestoreRunning] = useState(false)
  /**
   * THE FACT, not the action: the shell has answered about the stored account.
   * Written by `settle` only, which is the one place that also publishes
   * `restoreRunning: false`, so the two can never disagree.
   */
  const restoreSettled = useRef(false)
  const register = input.register
  const readBridge = input.readBridge
  const readBridgeRef = useRef(readBridge)
  readBridgeRef.current = readBridge

  useIsomorphicLayoutEffect(() => {
    if (restoreSettled.current) return
    const bridge = (readBridgeRef.current ?? readCodevalancheStudioAccountRestoreBridge)()
    // A settle, not a release: a host with no bridge has nothing to restore, so
    // the identity under this surface is the one the session endpoint answered.
    if (!bridge?.getState) {
      restoreSettled.current = true
      setRestoreRunning(false)
      return
    }

    // Held from here rather than from the first frame: the restore is fired
    // before this document is navigated to, so its frame can predate the
    // subscription, and the `getState` round trip below is itself a window in
    // which the gate could otherwise lift.
    let disposed = false
    let held = true
    register.hold(CODEVALANCHE_STUDIO_ACCOUNT_RESTORE_HOLD_ID)
    const releaseHold = () => {
      if (!held) return
      held = false
      register.release(CODEVALANCHE_STUDIO_ACCOUNT_RESTORE_HOLD_ID)
    }
    const settle = () => {
      if (disposed) return
      restoreSettled.current = true
      setRestoreRunning(false)
      releaseHold()
    }
    const decide = (state: unknown) => {
      if (disposed) return
      const decision = decideCodevalancheStudioAccountRestoreHold(
        state as Parameters<typeof decideCodevalancheStudioAccountRestoreHold>[0],
      )
      if (decision === "hold") {
        setRestoreSeen(true)
        setRestoreRunning(true)
        return decision
      }
      settle()
      return decision
    }

    let unsubscribe: (() => void) | undefined
    try {
      unsubscribe = bridge.onState?.((state) => { decide(state) })
    } catch {
      settle()
    }
    void bridge.getState().then((result) => {
      // A snapshot requested before a settling event cannot revive that
      // completed restore. A request from a cleaned-up effect owns no state.
      if (disposed || restoreSettled.current) return
      if (result?.ok !== true) return settle()
      decide(result.state)
    }).catch(settle)

    return () => {
      disposed = true
      unsubscribe?.()
      // The holder is going away, so the hold must go with it — a hold nobody
      // owns is the permanent logo the bound exists to prevent. Nothing is
      // recorded: if the restore has not settled, the next run holds again.
      releaseHold()
    }
  }, [register])

  return { restoreSeen, restoreRunning }
}
