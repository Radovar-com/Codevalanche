/**
 * Lot E — E5 (Q87): THE STUDIO'S HALF OF THE CLOSE QUESTION.
 *
 * WHAT WAS MEASURED (installed 0.2.7811, 25 Sep 2026, RAPORT-ZI-20260925 Q87):
 * File ▸ Exit, Alt+F4 and the ✕ closed Codevalanche at once while an agent was
 * running; "Restart to update" asked first. Now the shell holds the Studio
 * window's close while this page listens
 * (`desktop/src-tauri/src/window/close_gate.rs`) and dispatches
 * `codevalanche-desktop-close-requested` here. This controller answers it with
 * the restart gate's own rule and words (reason `"quit"`):
 *
 * - `asking` at once, for every close — before the Running read — so the shell
 *   knows the page is alive (a page that cannot say it within 3 s is closed);
 * - one question at a time: a close while the question is open is acked again
 *   and asks nothing new;
 * - `showing` just before the question appears (the shell brings the window
 *   forward, so it is never asked in a minimized window);
 * - `accepted` immediately when nothing is running or the person chose Quit:
 *   hide while the live renderer finishes its save/update arm;
 * - `quit` only after those gates settle; `stay` on Cancel or question failure.
 *
 * Owner, 10 Oct 2026: a verified update installs when the person quits. Once
 * the answer is known — nothing running, or the person chose Quit — the page
 * ARMS that install (`armUpdateInstallOnQuit`) beside the preference save; the
 * shell re-verifies and installs only after its own teardown. Cancel, and a
 * question that failed, arm nothing.
 *
 * Live bug #38: the arm shared the save's 2 s bound, after four requests in a
 * row, so a slow answer installed nothing and said nothing. Its reads now start
 * when the close is requested (`prepareUpdateInstallOnQuit`), it has its own
 * bound (`CODEVALANCHE_QUIT_GATE_ARM_TIMEOUT_MS`), and an arm that outlives it
 * is reported (`updateInstallOnQuitTimedOut`) so main.log says why.
 *
 * No React here; `CodevalancheStudioQuitGate.tsx` mounts it.
 */
import { invokeCloseGate, type DesktopHostArgs } from "../../../lib/generated/contracts/desktop-host/index.ts"
import type { CodevalancheRestartGateVerdict } from "./codevalancheStudioRestartGateModel.ts"

/** A stuck preference PATCH must not hold a confirmed close forever. */
export const CODEVALANCHE_QUIT_GATE_SAVE_TIMEOUT_MS = 2_000

/**
 * Plan fundație A1 (3 Dec 2026): how long a confirmed close waits for the store
 * to confirm the latest revision of every edited draft. Past it the window
 * comes back with the text; it is never a permission to quit.
 */
const CODEVALANCHE_QUIT_GATE_DRAFTS_TIMEOUT_MS = 6_000

/** The install-at-quit arm's own bound, never shortened by the save's. */
export const CODEVALANCHE_QUIT_GATE_ARM_TIMEOUT_MS = 5_000

/** The event the shell dispatches in this page when it holds a close (`CLOSE_REQUESTED_EVENT`). */
export { CODEVALANCHE_DESKTOP_CLOSE_REQUESTED_EVENT, onDesktopCloseRequest } from "../../../lib/generated/contracts/desktop-host/window-events.ts"

/** The words the shell honours (`CloseGateSignal`). */
export type CodevalancheQuitGateSignal = DesktopHostArgs<"window_close_gate">["signal"]

export type CodevalancheStudioQuitGate = {
  /** The shell held a close and asks this page. */
  readonly onCloseRequested: () => void
}

export function createCodevalancheStudioQuitGate(input: {
  readonly send: (signal: CodevalancheQuitGateSignal) => unknown | Promise<unknown>
  readonly confirm: (
    reason: "quit",
    options: { readonly onAsk: () => void },
  ) => Promise<CodevalancheRestartGateVerdict>
  readonly beforeQuit?: () => Promise<void>
  /**
   * True only when the store confirmed the latest revision of every edited
   * draft. Anything else (false, a throw, no answer within
   * `CODEVALANCHE_QUIT_GATE_DRAFTS_TIMEOUT_MS`) brings the window back with
   * the text, quits nothing and arms nothing.
   */
  readonly confirmDraftsBeforeQuit?: () => Promise<boolean>
  /** A selected answer must be acknowledged before the window can close. */
  readonly confirmDecisionsBeforeQuit?: () => Promise<boolean>
  /** The window came back because a draft is not saved: the person is told. */
  readonly draftsNotSaved?: () => void
  readonly armUpdateInstallOnQuit?: (request: { readonly quitConfirmed: boolean }) => Promise<void>
  /** Starts the arm's reads when the close is requested, before the answer. */
  readonly prepareUpdateInstallOnQuit?: () => void
  /** The arm outlived its bound: the shell is told, for main.log. */
  readonly updateInstallOnQuitTimedOut?: () => void
}): CodevalancheStudioQuitGate {
  let open = false
  return {
    onCloseRequested() {
      input.send("asking")
      if (open) return
      open = true
      try {
        input.prepareUpdateInstallOnQuit?.()
      } catch {
        // The arm reads again after the answer.
      }
      void (async () => {
        let verdict: CodevalancheRestartGateVerdict
        // Only an answered question may arm the install at quit.
        let answered = false
        try {
          verdict = await input.confirm("quit", { onAsk: () => input.send("showing") })
          answered = true
        } catch {
          // A hidden held window must return when its question failed; a
          // missing answer is not permission to destroy the live renderer.
          verdict = "declined"
        }
        const armUpdate = answered && verdict !== "declined" ? input.armUpdateInstallOnQuit : undefined
        if (verdict !== "declined") {
          let hidden: unknown
          try {
            hidden = await input.send("accepted")
          } catch {
            hidden = null
          }
          // Only the native window handler may confirm disappearance. Sending
          // a message is not that ACK; a missing/refused ACK restores the gate.
          if (!hidden || typeof hidden !== "object" || !("ok" in hidden) || hidden.ok !== true) {
            open = false
            input.send("stay")
            return
          }
        }
        // Drafts and decisions share the original save deadline. A late draft
        // acknowledgement must never initiate delivery after the window returned.
        const deadline = performance.now() + CODEVALANCHE_QUIT_GATE_DRAFTS_TIMEOUT_MS
        if (verdict !== "declined" && input.confirmDraftsBeforeQuit) {
          const confirmDrafts = input.confirmDraftsBeforeQuit
          let saved: boolean | undefined
          try {
            saved = await withinResult(Promise.resolve().then(confirmDrafts), CODEVALANCHE_QUIT_GATE_DRAFTS_TIMEOUT_MS)
          } catch {
            saved = undefined
          }
          if (!saved) {
            // The words come first: no quit and no install at quit on an
            // unconfirmed draft. The person can close again to retry.
            open = false
            input.send("stay")
            // Telling is best effort; the window is already back.
            if (saved === undefined) void Promise.resolve().then(() => input.draftsNotSaved?.()).catch(() => undefined)
            return
          }
        }
        if (verdict !== "declined" && input.confirmDecisionsBeforeQuit) {
          const remaining = deadline - performance.now()
          if (remaining <= 0 || !await withinResult(Promise.resolve().then(input.confirmDecisionsBeforeQuit), remaining)) {
            open = false
            input.send("stay")
            return
          }
        }
        if (verdict !== "declined" && (input.beforeQuit || armUpdate)) {
          // Each on its own bound, side by side: a slow save never starves the arm.
          // A failed best-effort save (or arm) cannot prevent an already confirmed quit.
          await Promise.allSettled([
            input.beforeQuit ? within(Promise.resolve().then(input.beforeQuit), CODEVALANCHE_QUIT_GATE_SAVE_TIMEOUT_MS) : undefined,
            armUpdate
              ? within(
                  Promise.resolve().then(() => armUpdate({ quitConfirmed: verdict === "confirmed" })),
                  CODEVALANCHE_QUIT_GATE_ARM_TIMEOUT_MS,
                  input.updateInstallOnQuitTimedOut,
                )
              : undefined,
          ])
        }
        open = false
        input.send(verdict === "declined" ? "stay" : "quit")
      })()
    },
  }
}

/** The value of `work`, or `undefined` when it rejects or `ms` passes first. */
async function withinResult<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work.then((value) => value, () => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Settles when `work` settles or after `ms`, whichever is first; never rejects. */
async function within(work: Promise<unknown>, ms: number, onTimeout?: () => void): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  try {
    await Promise.race([
      work.then(() => undefined, () => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => { timedOut = true; resolve() }, ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
  if (timedOut) {
    try {
      onTimeout?.()
    } catch {
      // Reporting is best effort.
    }
  }
}

type CodevalancheDesktopCloseGateGlobal = {
  codevalancheDesktop?: { windowControls?: { closeGate?: unknown } }
}

/** The shell's door for the answer, or `null` (a browser tab, or a shell without the gate). */
export function readCodevalancheDesktopCloseGate(
  globalLike: CodevalancheDesktopCloseGateGlobal = globalThis as CodevalancheDesktopCloseGateGlobal,
): ((signal: CodevalancheQuitGateSignal) => ReturnType<typeof invokeCloseGate>) | null {
  const door = globalLike?.codevalancheDesktop?.windowControls?.closeGate
  return typeof door === "function" ? signal => invokeCloseGate(signal, value => door(value)) : null
}
