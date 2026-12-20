/**
 * Mount-scheduling POLICY for the Studio chat surface.
 *
 * Pure by construction: no React, no timers, no clock. It answers one question
 * — "mount the heavy transcript now, or wait, and for how long at most?" — and
 * the caller owns the actual timer. That split is what makes the bound testable
 * at the extremes instead of only observable as a hang.
 *
 * The defect this exists to prevent is the second one the donor had to fix, not
 * the first. Deferring a heavy mount behind a paint is a real win on a long
 * thread; an UNBOUNDED deferral is a dead composer. Once the wait has no
 * ceiling, any input the heuristic did not anticipate (a paused animation
 * frame, a transcript length that arrived as NaN, a run that keeps re-arming
 * the wait) leaves the user typing into a loader. A composer that mounts a
 * little late is a slow composer; a composer that never mounts is a broken one.
 *
 * So every decision here carries a finite, non-negative `delayMs` that is
 * clamped to a DECLARED maximum, and any user interaction collapses the wait to
 * zero.
 */

/**
 * Below this many transcript entries the surface mounts immediately.
 *
 * Deferring a cheap mount is pure added latency: on a short thread the wait
 * costs more than the paint it was protecting.
 */
export const CODEVALANCHE_DEFERRED_CHAT_MOUNT_DEFER_THRESHOLD_ENTRIES = 120

/** Floor for a deferral, roughly one frame. A 0 ms "defer" is just a mount. */
export const CODEVALANCHE_DEFERRED_CHAT_MOUNT_MIN_DELAY_MS = 16

/** How much each entry past the threshold adds to the wait, before clamping. */
const CODEVALANCHE_DEFERRED_CHAT_MOUNT_DELAY_PER_ENTRY_MS = 2

/**
 * The declared ceiling. NO decision this module produces may exceed it, for any
 * input, however corrupt. This is the number the fossils drive the extremes
 * against.
 *
 * 500 ms -> 150 ms (Lot 3, step 7), and the reason is measured, not guessed.
 *
 * The wait exists to let the composer paint before the transcript's mount, so it
 * only has to cover the mount it is hiding. Before the visible window, that mount
 * was unbounded in practice: on the reference profile copy, a 2 000-entry thread
 * spent 2 224 ms inside the transcript's own render spans across 1 000 Markdown
 * subtrees, with a worst single subtree of 1 608 ms and a 1 640 ms longest task.
 * Against that, 500 ms was not generous, it was optimistic.
 *
 * With the window (transcript/visibleWindow.ts) the transcript renders at most
 * its base window of turns until the reader asks for more, and the same
 * measurement reads: 147 ms of transcript render spans for the 2 000-entry
 * thread, 145 ms at 80 entries, 258 ms at 500, worst single Markdown subtree
 * 65 ms, and the composer keystroke that reconciles the whole transcript fell
 * from 562 ms to 76 ms. 150 ms covers the work the wait is hiding, with the
 * measured worst case inside it.
 *
 * The timer itself is NOT removed, and the threshold is unchanged. The plan is
 * explicit that the deferral may be reduced only after the real cost has fallen
 * and never by deleting the protection: a composer that mounts a little late is
 * slow, a composer that never mounts is broken, and every property that made
 * this module safe — the finite clamp, the interaction collapse, the tighter
 * active-run ceiling — still holds.
 */
export const CODEVALANCHE_DEFERRED_CHAT_MOUNT_MAX_DELAY_MS = 150

/**
 * A tighter ceiling while a run is streaming.
 *
 * During a live run the policy is re-evaluated on every appended activity, and
 * each re-evaluation restarts the caller's timer. A size-proportional wait that
 * is re-armed faster than it elapses never fires at all — the composer stays on
 * the loader for the whole run. Capping the active-run wait well under the idle
 * ceiling is what makes a re-armed deferral still converge.
 */
export const CODEVALANCHE_DEFERRED_CHAT_MOUNT_ACTIVE_RUN_MAX_DELAY_MS = 120

export type CodevalancheDeferredChatMountInput = {
  /** Transcript entries the surface would render. Not trusted to be sane. */
  readonly transcriptSize: number
  /** True while a turn is streaming into this thread. */
  readonly runActive: boolean
  /** True once the user has typed, clicked or focused the composer. */
  readonly userInteracted: boolean
}

type CodevalancheDeferredChatMountNowReason =
  | "user_interacted"
  | "transcript_below_defer_threshold"

type CodevalancheDeferredChatMountDeferReason =
  | "transcript_large_idle"
  | "transcript_large_active_run"

/**
 * Both arms carry `delayMs` and `maxDelayMs`. Keeping the delay on the "now"
 * arm too is deliberate: a caller that reads `decision.delayMs` without first
 * narrowing the union still gets a number, never `undefined` reaching a timer.
 */
export type CodevalancheDeferredChatMountDecision =
  | {
      readonly mount: "now"
      readonly reasonCode: CodevalancheDeferredChatMountNowReason
      readonly delayMs: 0
      readonly maxDelayMs: number
    }
  | {
      readonly mount: "deferred"
      readonly reasonCode: CodevalancheDeferredChatMountDeferReason
      readonly delayMs: number
      readonly maxDelayMs: number
    }

/**
 * Folds any number the caller could hand us into a usable entry count.
 *
 * `transcriptSize` is typically `messages.length + activities.length`. If either
 * side is momentarily `undefined` the sum is NaN, and NaN survives every
 * arithmetic step below — `Math.min(NaN, 500)` is NaN, so the clamp would pass
 * NaN straight through to `setTimeout`. Non-finite and negative sizes therefore
 * collapse to 0, which mounts immediately: for input nobody can interpret, the
 * safe direction is a live composer, not a longer wait.
 */
export function normalizeCodevalancheDeferredChatMountTranscriptSize(value: number): number {
  if (!Number.isFinite(value)) return 0
  if (value <= 0) return 0
  return Math.floor(value)
}

/** The ceiling in force for this run state. Never above the declared maximum. */
export function resolveCodevalancheDeferredChatMountMaxDelayMs(runActive: boolean): number {
  return runActive
    ? CODEVALANCHE_DEFERRED_CHAT_MOUNT_ACTIVE_RUN_MAX_DELAY_MS
    : CODEVALANCHE_DEFERRED_CHAT_MOUNT_MAX_DELAY_MS
}

/**
 * Last gate before a number becomes a wait.
 *
 * It clamps the CEILING as well as the delay, so a caller-supplied bound cannot
 * raise the wait above `CODEVALANCHE_DEFERRED_CHAT_MOUNT_MAX_DELAY_MS`. Without that
 * second clamp the "declared maximum" would only be a default, and any future
 * call site could re-open the unbounded wait this module exists to close.
 */
export function clampCodevalancheDeferredChatMountDelayMs(
  delayMs: number,
  maxDelayMs: number,
): number {
  // A non-finite delay reaches this function whenever the size-proportional
  // arithmetic overflows. Falling back to the floor keeps the surface alive.
  if (!Number.isFinite(delayMs)) return CODEVALANCHE_DEFERRED_CHAT_MOUNT_MIN_DELAY_MS
  const bound = Number.isFinite(maxDelayMs)
    ? Math.max(0, Math.min(maxDelayMs, CODEVALANCHE_DEFERRED_CHAT_MOUNT_MAX_DELAY_MS))
    : CODEVALANCHE_DEFERRED_CHAT_MOUNT_MAX_DELAY_MS
  return Math.max(0, Math.min(Math.round(delayMs), bound))
}

/**
 * Total: every combination of size, run state and interaction yields exactly one
 * decision with a finite, clamped delay.
 */
export function resolveCodevalancheDeferredChatMountDecision(
  input: CodevalancheDeferredChatMountInput,
): CodevalancheDeferredChatMountDecision {
  const maxDelayMs = resolveCodevalancheDeferredChatMountMaxDelayMs(input.runActive)

  // Interaction wins over every heuristic. The user has already told us the
  // surface is wanted; continuing to wait means their keystrokes land in a
  // loader, which is the exact failure that makes a deferred mount feel broken.
  if (input.userInteracted) {
    return { mount: "now", reasonCode: "user_interacted", delayMs: 0, maxDelayMs }
  }

  const transcriptSize = normalizeCodevalancheDeferredChatMountTranscriptSize(input.transcriptSize)

  // Short thread: the paint the deferral protects is cheaper than the deferral.
  if (transcriptSize < CODEVALANCHE_DEFERRED_CHAT_MOUNT_DEFER_THRESHOLD_ENTRIES) {
    return {
      mount: "now",
      reasonCode: "transcript_below_defer_threshold",
      delayMs: 0,
      maxDelayMs,
    }
  }

  const entriesOverThreshold =
    transcriptSize - CODEVALANCHE_DEFERRED_CHAT_MOUNT_DEFER_THRESHOLD_ENTRIES
  const rawDelayMs =
    CODEVALANCHE_DEFERRED_CHAT_MOUNT_MIN_DELAY_MS
    + entriesOverThreshold * CODEVALANCHE_DEFERRED_CHAT_MOUNT_DELAY_PER_ENTRY_MS

  return {
    mount: "deferred",
    reasonCode: input.runActive ? "transcript_large_active_run" : "transcript_large_idle",
    delayMs: clampCodevalancheDeferredChatMountDelayMs(rawDelayMs, maxDelayMs),
    maxDelayMs,
  }
}

/**
 * Collapses an already-armed deferral the moment the user touches the composer.
 *
 * Callers hold the decision across renders, so re-deriving it is not enough: the
 * keystroke that proves the surface is wanted has to cancel the wait that was
 * armed before it. Returning a fresh "now" decision (rather than mutating) keeps
 * the reason visible in the same field every other path uses.
 */
export function applyCodevalancheDeferredChatMountInteraction(
  decision: CodevalancheDeferredChatMountDecision,
): CodevalancheDeferredChatMountDecision {
  return {
    mount: "now",
    reasonCode: "user_interacted",
    delayMs: 0,
    maxDelayMs: decision.maxDelayMs,
  }
}

/**
 * An idle delay becomes stale as soon as streaming starts. The live response is
 * part of the transcript contract, so a false-to-true transition mounts now
 * instead of inheriting a timer calculated for an inactive conversation.
 */
export function shouldMountCodevalancheDeferredChatTranscriptImmediately(input: {
  readonly wasRunActive: boolean
  readonly runActive: boolean
}): boolean {
  return !input.wasRunActive && input.runActive
}
