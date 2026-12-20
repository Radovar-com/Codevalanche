/**
 * codevalancheSubscriptionPace.ts
 *
 * The pace of one subscription window: not "how much is left" (the provider
 * reports that) but "is that more or less than there SHOULD be left by now, and
 * will it last to the reset". Pure arithmetic over four numbers the provider
 * reported, so a test can run every edge of it.
 *
 * The model: a window of length L minutes resets at `resetsAt`. Usage is
 * assumed to be spread evenly over the window, so at `now` the share that
 * SHOULD be used is the share of the window that has elapsed.
 *
 *   elapsed       = clamp(1 - (resetsAt - now) / L, 0, 1)
 *   expectedUsed  = 100 * elapsed
 *   reserve       = expectedUsed - used        (> 0 in reserve, < 0 in deficit)
 *   rate          = used / (elapsed * L)       per minute, since the window began
 *   runs out in   = (100 - used) / rate        if that is before the reset
 *
 * Honesty rules, all of them the repo's rule that an absent reading is absent
 * and never zero:
 *
 *   - A window with no percentage, no reset moment, no length, or a reset
 *     moment already behind `now` has no pace. It returns null; a window that
 *     rolled over describes a window that no longer exists.
 *   - With nothing elapsed yet but something used, the rate is undefined. The
 *     projection is `unknown`, never "runs out in 0m".
 *   - At 100% used the answer is `exhausted`, not a projection.
 *   - "On pace" is a verdict about the WHOLE-percent figure the reader sees: a
 *     reserve of 0.4 prints as 0%, and "0% in reserve" would be noise.
 */

export const CODEVALANCHE_SUBSCRIPTION_FIVE_HOUR_MINUTES = 300
export const CODEVALANCHE_SUBSCRIPTION_WEEKLY_MINUTES = 10_080

const MINUTE_MS = 60_000

export type CodevalancheSubscriptionPaceInput = {
  /** Provider-reported consumed percentage (0-100); null/undefined = unreported. */
  readonly usedPercent: number | null | undefined
  /** Unix SECONDS at which the window resets, as the usage store keeps it. */
  readonly resetsAtUnixSeconds: number | null | undefined
  /** The window's length in minutes (300 for 5 h, 10 080 for a week). */
  readonly windowMinutes: number | null | undefined
  readonly nowMs: number
}

type CodevalancheSubscriptionPaceProjection =
  | { readonly kind: "lasts" }
  | { readonly kind: "runsOut"; readonly minutes: number }
  | { readonly kind: "exhausted" }
  /** Used something, nothing elapsed: no rate to extrapolate from. */
  | { readonly kind: "unknown" }

export type CodevalancheSubscriptionPace = {
  readonly windowMinutes: number
  /** Whole and fractional minutes to the reset; always > 0. */
  readonly minutesUntilReset: number
  /** 0-1: the share of the window that has elapsed. */
  readonly elapsedFraction: number
  /** 0-100: the share that should be used by now. */
  readonly expectedUsedPercent: number
  /** 0-100: the reported figure, bounded. */
  readonly usedPercent: number
  /** expected - used, unrounded; positive is reserve. */
  readonly reservePercent: number
  /** The reserve as the reader sees it: whole percent, signed. */
  readonly reserveRoundedPercent: number
  readonly standing: "reserve" | "deficit" | "onPace"
  readonly projection: CodevalancheSubscriptionPaceProjection
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

export function computeCodevalancheSubscriptionPace(
  input: CodevalancheSubscriptionPaceInput,
): CodevalancheSubscriptionPace | null {
  const { usedPercent, resetsAtUnixSeconds, windowMinutes, nowMs } = input
  if (!finite(usedPercent) || !finite(resetsAtUnixSeconds) || !finite(windowMinutes) || !finite(nowMs)) return null
  if (windowMinutes <= 0) return null
  const minutesUntilReset = (resetsAtUnixSeconds * 1_000 - nowMs) / MINUTE_MS
  if (!(minutesUntilReset > 0)) return null

  const used = Math.max(0, Math.min(100, usedPercent))
  const elapsedFraction = Math.max(0, Math.min(1, 1 - minutesUntilReset / windowMinutes))
  const expectedUsedPercent = 100 * elapsedFraction
  const reservePercent = expectedUsedPercent - used
  // Half away from zero, so +0.5 and -0.5 are the same size of "off pace" (Math.round(-0.5) is -0).
  const reserveRoundedPercent = Math.sign(reservePercent) * Math.round(Math.abs(reservePercent)) + 0 // + 0 folds -0 into 0
  const standing = reserveRoundedPercent > 0 ? "reserve" : reserveRoundedPercent < 0 ? "deficit" : "onPace"

  return {
    windowMinutes,
    minutesUntilReset,
    elapsedFraction,
    expectedUsedPercent,
    usedPercent: used,
    reservePercent,
    reserveRoundedPercent,
    standing,
    projection: projectWindow({ used, elapsedFraction, windowMinutes, minutesUntilReset }),
  }
}

function projectWindow(input: {
  used: number
  elapsedFraction: number
  windowMinutes: number
  minutesUntilReset: number
}): CodevalancheSubscriptionPaceProjection {
  if (input.used >= 100) return { kind: "exhausted" }
  // Nothing consumed: any rate is zero, and zero lasts.
  if (input.used <= 0) return { kind: "lasts" }
  const elapsedMinutes = input.elapsedFraction * input.windowMinutes
  // Used something with no time behind it: the rate is undefined (it would be
  // infinite), and an infinite rate would print as "runs out in 0m".
  if (!(elapsedMinutes > 0)) return { kind: "unknown" }
  const rate = input.used / elapsedMinutes
  const minutesToEmpty = (100 - input.used) / rate
  return minutesToEmpty < input.minutesUntilReset
    ? { kind: "runsOut", minutes: minutesToEmpty }
    : { kind: "lasts" }
}

/**
 * Where the pace mark sits on a bar that shows the share REMAINING: the share
 * that should still be left by now. A fill that reaches past the mark is in
 * reserve; one that stops short of it is in deficit.
 */
export function codevalancheSubscriptionPaceMarkPercent(pace: CodevalancheSubscriptionPace): number {
  return Math.max(0, Math.min(100, 100 - pace.expectedUsedPercent))
}

export type CodevalancheSubscriptionDurationParts =
  | { readonly kind: "days"; readonly days: number }
  | { readonly kind: "daysHours"; readonly days: number; readonly hours: number }
  | { readonly kind: "hours"; readonly hours: number }
  | { readonly kind: "hoursMinutes"; readonly hours: number; readonly minutes: number }
  | { readonly kind: "minutes"; readonly minutes: number }

/**
 * A span in the spelling the card uses: "1d 12h" from a day up (minutes are
 * noise at that scale), "3h 51m" from an hour, "45m" below. Rounded to whole
 * minutes first and never below one, so 59.6 minutes reads "1h", not "60m".
 * Words are the caller's (locale keys); this only decides which pieces exist.
 */
export function splitCodevalancheSubscriptionDuration(minutes: number): CodevalancheSubscriptionDurationParts {
  const total = Math.max(1, Math.round(finite(minutes) ? minutes : 0))
  if (total >= 24 * 60) {
    const days = Math.floor(total / (24 * 60))
    const hours = Math.floor((total % (24 * 60)) / 60)
    return hours > 0 ? { kind: "daysHours", days, hours } : { kind: "days", days }
  }
  if (total >= 60) {
    const hours = Math.floor(total / 60)
    const rest = total % 60
    return rest > 0 ? { kind: "hoursMinutes", hours, minutes: rest } : { kind: "hours", hours }
  }
  return { kind: "minutes", minutes: total }
}
