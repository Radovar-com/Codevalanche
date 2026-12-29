/**
 * codevalancheDesktopRateLimitFreshness.ts
 *
 * One source of truth for the two honesty questions every rate-limit surface
 * kept answering differently:
 *
 *   1. Is a STORED limit status still describing NOW, or is it a leftover?
 *      The usage store merges patches, so `fiveHourStatus` survives every turn
 *      that carries no `rate_limit_event`. Without an age it is impossible to
 *      tell a warning raised sixty seconds ago from one raised four days ago,
 *      and the second one is a false statement about the present.
 *
 *   2. How is a reset moment rendered without dressing an old timestamp up as
 *      a plausible-looking time today? `toLocaleTimeString` on a four-day-old
 *      reset yields a bare "06:45 PM", which reads as "this evening". That is
 *      a fabricated fact shown to the user.
 *
 * Both answers are deliberately fail-closed: when the age of a signal cannot
 * be established, the answer is "unknown", never "current". Callers must not
 * raise a live warning from an "unknown" or "expired" signal — silence is a
 * missing notification, while a stale warning is a wrong one.
 *
 * Formatting is built from local-time components on purpose rather than from
 * `toLocaleString`, so the rendered text is deterministic, ASCII-clean, and
 * unambiguous about WHICH DAY a reset falls on regardless of host locale.
 */

import type { UsageFields, UsageRow, UsageWindow } from "../../generated/contracts/workspace-routes/usage-limits.ts"

/**
 * The status vocabulary the provider layer emits. This is the single typed
 * declaration; the previous surfaces each carried their own hand-written
 * two-element set or doc comment, so a new status meant silent divergence.
 */
export type CodevalancheDesktopRateLimitStatus = "allowed" | "allowed_warning" | "rejected"

export const CODEVALANCHE_DESKTOP_RATE_LIMIT_STATUSES: readonly CodevalancheDesktopRateLimitStatus[] =
  Object.freeze(["allowed", "allowed_warning", "rejected"] as const)

/**
 * The statuses that are worth interrupting a conversation for. Derived from
 * the vocabulary above rather than written out again, so adding a status to
 * the vocabulary forces an explicit decision here instead of silent silence.
 */
export const CODEVALANCHE_DESKTOP_RATE_LIMIT_NOTICE_STATUSES: readonly CodevalancheDesktopRateLimitStatus[] =
  Object.freeze(CODEVALANCHE_DESKTOP_RATE_LIMIT_STATUSES.filter((status) => status !== "allowed"))

export function isCodevalancheDesktopRateLimitStatus(value: unknown): value is CodevalancheDesktopRateLimitStatus {
  return typeof value === "string"
    && (CODEVALANCHE_DESKTOP_RATE_LIMIT_STATUSES as readonly string[]).includes(value)
}

/**
 * "current"  - the signal demonstrably describes the window we are in now.
 * "expired"  - the window it described has already rolled over, or the
 *              observation is older than any window the provider names.
 * "unknown"  - there is no evidence either way. Treated as NOT current.
 */
export type CodevalancheDesktopRateLimitFreshness = "current" | "expired" | "unknown"

/**
 * The longest a limit observation may be trusted when the provider gave no
 * reset time at all. Five hours is the shortest window Claude Code names, so
 * beyond it an unanchored observation cannot be claimed to describe now.
 */
const CODEVALANCHE_DESKTOP_RATE_LIMIT_UNANCHORED_MAX_AGE_MS = 5 * 60 * 60 * 1_000

export function classifyCodevalancheDesktopRateLimitFreshness(input: {
  resetsAtUnixSeconds: number | null
  observedAtMs: number | null
  nowMs: number
}): CodevalancheDesktopRateLimitFreshness {
  const { resetsAtUnixSeconds, observedAtMs, nowMs } = input
  if (!Number.isFinite(nowMs)) return "unknown"

  if (resetsAtUnixSeconds !== null && Number.isFinite(resetsAtUnixSeconds)) {
    const resetsAtMs = resetsAtUnixSeconds * 1_000
    if (!Number.isFinite(resetsAtMs)) return "unknown"
    // The window this status described has already rolled over. Whatever the
    // status said, it no longer says anything about the present.
    return resetsAtMs <= nowMs ? "expired" : "current"
  }

  if (observedAtMs !== null && Number.isFinite(observedAtMs)) {
    const age = nowMs - observedAtMs
    // A timestamp from the future is a broken clock, not evidence of freshness.
    if (age < 0) return "unknown"
    return age > CODEVALANCHE_DESKTOP_RATE_LIMIT_UNANCHORED_MAX_AGE_MS ? "expired" : "current"
  }

  return "unknown"
}

/** New window evidence retires an older app rejection, never fabricates allowed. */
export function isCodevalancheDesktopRejectionSupersededByWindows(entry: unknown): boolean {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false
  const record = entry as UsageFields<UsageRow>
  if (record.fiveHourStatus !== "rejected" || !Array.isArray(record.rateLimitWindows) || record.rateLimitWindows.length === 0) return false
  const rejectionAt = record.limitStatusObservedAt ?? record.rateLimitObservedAt
  if (typeof rejectionAt !== "number" || !Number.isFinite(rejectionAt)) return false
  let newest = Number.NEGATIVE_INFINITY
  for (const value of record.rateLimitWindows) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false
    const window = value as UsageFields<UsageWindow>
    if (typeof window.usedPercent !== "number" || !Number.isFinite(window.usedPercent) || window.usedPercent >= 100) return false
    if (typeof window.observedAt === "number" && Number.isFinite(window.observedAt)) newest = Math.max(newest, window.observedAt)
  }
  return newest > rejectionAt
}

export type CodevalancheDesktopRateLimitResetDescription = {
  /** "unknown" - no usable reset time; "passed" - already in the past;
   *  "today" / "dated" - still ahead, on today's date or another date. */
  kind: "unknown" | "passed" | "today" | "dated"
  /** Deterministic local "YYYY-MM-DD HH:MM", or null when unusable. */
  absolute: string | null
  /** A complete, honest phrase safe to embed in user-facing copy. */
  text: string
  /**
   * The same fact in the fewest characters that keep it unambiguous, for
   * surfaces with a width budget - the composer card, and the phone companion
   * that mirrors it.
   *
   * The full `text` spells the date out because it may be read in isolation
   * (a toast, a transcript entry read days later). A rate-limit window is at
   * most a week long, so inside that horizon a weekday names the day with no
   * ambiguity and a third of the characters; past it, the short form falls
   * back to a date rather than to a weekday that could mean either of two
   * days. Same source moment, same rules, one owner.
   */
  shortText: string
}

export function describeCodevalancheDesktopRateLimitReset(input: {
  resetsAtUnixSeconds: number | null
  nowMs: number
}): CodevalancheDesktopRateLimitResetDescription {
  const { resetsAtUnixSeconds, nowMs } = input
  if (resetsAtUnixSeconds === null || !Number.isFinite(resetsAtUnixSeconds)) {
    return { kind: "unknown", absolute: null, text: "Reset time unknown", shortText: "Reset unknown" }
  }
  const resetsAt = new Date(resetsAtUnixSeconds * 1_000)
  if (Number.isNaN(resetsAt.valueOf())) {
    return { kind: "unknown", absolute: null, text: "Reset time unknown", shortText: "Reset unknown" }
  }
  const absolute = formatLocalDateTime(resetsAt)
  if (resetsAt.valueOf() <= nowMs) {
    // Never a bare time-of-day here: a bare clock reading on a past moment is
    // exactly the "plausible-looking wrong time" this module exists to stop.
    // The short form keeps the date for the same reason.
    return {
      kind: "passed",
      absolute,
      text: `Reset time ${absolute} has passed`,
      shortText: `Reset ${absolute} passed`,
    }
  }
  const now = new Date(nowMs)
  if (isSameLocalDay(resetsAt, now)) {
    return {
      kind: "today",
      absolute,
      text: `Resets today at ${formatLocalClock(resetsAt)}`,
      shortText: `Resets ${formatLocalClock(resetsAt)}`,
    }
  }
  return {
    kind: "dated",
    absolute,
    text: `Resets ${absolute}`,
    shortText: `Resets ${formatShortFutureDay(resetsAt, now)}`,
  }
}

/**
 * The shortest unambiguous way to name a future day.
 *
 * A weekday is only unambiguous while fewer than seven distinct days separate
 * the two dates - at seven the name repeats and "Mon" could mean either
 * Monday. The comparison is by LOCAL CALENDAR DAY rather than by elapsed
 * milliseconds, so a reset 6.9 days out that lands on the eighth calendar day
 * still falls back to the date.
 */
function formatShortFutureDay(resetsAt: Date, now: Date): string {
  const dayGap = localDayIndex(resetsAt) - localDayIndex(now)
  if (dayGap >= 1 && dayGap <= 6) {
    return `${WEEKDAY_NAMES[resetsAt.getDay()]} ${formatLocalClock(resetsAt)}`
  }
  return `${MONTH_NAMES[resetsAt.getMonth()]} ${resetsAt.getDate()}`
}

/** Days since the epoch in LOCAL time, so two dates can be compared by calendar day. */
function localDayIndex(value: Date): number {
  return Math.floor(
    (value.valueOf() - value.getTimezoneOffset() * 60_000) / 86_400_000,
  )
}

// Fixed English names on purpose: this module builds every string from local
// date components rather than from `toLocaleString`, so the output is
// deterministic and identical on every host regardless of its locale.
const WEEKDAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const
const MONTH_NAMES = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
] as const

/**
 * Names the window a status applies to. The provider is the only source of
 * truth: an unreported window renders as unknown, never guessed from the
 * legacy "fiveHour*" field names.
 *
 * Total by construction. The declared parameter type is `string | null`, but
 * every real caller feeds this a field taken straight off a JSON body — the
 * usage route's `rateLimitType`, or the quota checkpoint's. A provider that
 * sends a number, an object or an array satisfies no compiler and reaches
 * here unchanged, and `rateLimitType.trim()` on a non-string is a TypeError.
 * That throw used to escape into the run: the conversation notice for a
 * quota stop is raised inside the lifecycle's own try block, so a malformed
 * window name turned a "your subscription limit was reached, the run will
 * resume" outcome into a generic "protocol failed", restored the prompt to
 * the composer and lost the notice entirely. A window we cannot read is an
 * unnamed window, not a crash.
 */
export function formatCodevalancheDesktopRateLimitWindow(rateLimitType: string | null): string {
  if (typeof rateLimitType !== "string") return "unknown"
  if (rateLimitType === "five_hour") return "5-hour"
  if (rateLimitType === "weekly") return "weekly"
  if (rateLimitType.trim().length > 0) return rateLimitType.trim().replace(/_/g, " ")
  return "unknown"
}

/** Slot words some providers put where a window name would go (Codex: "primary"/"secondary"). */
const CODEVALANCHE_RATE_LIMIT_SLOT_WORDS: ReadonlySet<string> = new Set(["primary", "secondary"])

/**
 * F12 (lot E, lane E4): the name a limit window is SHOWN by — its length when
 * the provider reported one, since Codex files its windows under the slot
 * words "primary"/"secondary" (report D35: the banner read "OpenAI Codex
 * primary limit reached") while Claude names them `five_hour`/`seven_day`.
 * Settings already labels both by minutes (`anthropicUsageCardModel.ts`).
 *
 * Returns a name `formatCodevalancheDesktopRateLimitWindow` renders:
 * 300 minutes or `five_hour` → `five_hour`; 10 080 minutes, `weekly` or
 * `seven_day` → `weekly`; any other window keeps the provider's own name, and a
 * bare slot word with no length says nothing (null), never a guess. The
 * stored rows keep the provider's words; only what is shown changes.
 */
export function resolveCodevalancheDesktopRateLimitWindowName(input: {
  readonly windowName: string | null | undefined
  readonly windowMinutes?: number | null
}): string | null {
  const name = typeof input.windowName === "string" ? input.windowName.trim() : ""
  const normalized = name.toLowerCase().replace(/[\s-]+/g, "_")
  const minutes = typeof input.windowMinutes === "number" && Number.isFinite(input.windowMinutes) ? input.windowMinutes : null
  if (minutes === 300 || normalized === "five_hour" || normalized === "5_hour") return "five_hour"
  if (minutes === 10_080 || normalized === "weekly" || normalized === "seven_day") return "weekly"
  if (!name || CODEVALANCHE_RATE_LIMIT_SLOT_WORDS.has(normalized)) return null
  return name
}

function isSameLocalDay(left: Date, right: Date): boolean {
  return left.getFullYear() === right.getFullYear()
    && left.getMonth() === right.getMonth()
    && left.getDate() === right.getDate()
}

function formatLocalDateTime(value: Date): string {
  return `${value.getFullYear()}-${pad2(value.getMonth() + 1)}-${pad2(value.getDate())} ${formatLocalClock(value)}`
}

function formatLocalClock(value: Date): string {
  return `${pad2(value.getHours())}:${pad2(value.getMinutes())}`
}

function pad2(value: number): string {
  return String(value).padStart(2, "0")
}
