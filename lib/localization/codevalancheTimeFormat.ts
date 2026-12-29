import {
  CODEVALANCHE_DEFAULT_UI_LOCALE,
  resolveCodevalancheFormattingLocale,
  type CodevalancheUiLocaleTag,
} from "./codevalancheLocaleCatalog.ts"
import type { CodevalancheTranslator } from "./codevalancheLocaleMessages.ts"

/**
 * Writing a time down: what this setting decides, and the one thing it must
 * never touch.
 *
 * THE CLOCK, NOT THE TIME ZONE. This preference chooses between a 12-hour and a
 * 24-hour clock, or defers to the language's own convention. It does NOT move
 * the instant. The time zone stays whatever the operating system says it is,
 * and is passed through `Intl` untouched, because a settings screen that
 * silently re-zones timestamps turns "the run finished at 09:14" into a lie
 * about when something happened — the single most damaging thing a
 * time-formatting setting can do.
 *
 * THE LANGUAGE DECIDES THE REST. Digits, separators, day periods and date order
 * come from the interface language, not from this control. `ar` renders Arabic
 * digits and an RTL day period; `ro` writes `14:32`; `en` writes `2:32 PM`.
 * Pinning the clock on top of that is an override of one axis, not a second
 * formatting system.
 */

export const CODEVALANCHE_TIME_FORMATS = ["system", "12-hour", "24-hour"] as const

export type CodevalancheTimeFormat = (typeof CODEVALANCHE_TIME_FORMATS)[number]

export const CODEVALANCHE_DEFAULT_TIME_FORMAT: CodevalancheTimeFormat = "system"

export function isCodevalancheTimeFormat(value: unknown): value is CodevalancheTimeFormat {
  return typeof value === "string" && (CODEVALANCHE_TIME_FORMATS as readonly string[]).includes(value)
}

export function normalizeCodevalancheTimeFormat(value: unknown): CodevalancheTimeFormat {
  return isCodevalancheTimeFormat(value) ? value : CODEVALANCHE_DEFAULT_TIME_FORMAT
}

export type CodevalancheTimePresentation = {
  readonly locale: CodevalancheUiLocaleTag
  readonly timeFormat: CodevalancheTimeFormat
  /**
   * IANA zone. Omitted means "this computer's zone", which is the only correct
   * default; it is never inferred from `locale`.
   */
  readonly timeZone?: string
}

export const CODEVALANCHE_DEFAULT_TIME_PRESENTATION: CodevalancheTimePresentation = Object.freeze({
  locale: CODEVALANCHE_DEFAULT_UI_LOCALE,
  timeFormat: CODEVALANCHE_DEFAULT_TIME_FORMAT,
})

/**
 * The hour-cycle override, as `Intl` options.
 *
 * `hourCycle` rather than `hour12`, on purpose: `hour12: false` resolves to
 * `h24` in a handful of locales (Japanese writes midnight as 24:00), so a user
 * who asked for a 24-hour clock would still see an hour nobody else prints.
 * `h23` pins 00-23 everywhere, and `h12` pins 1-12.
 */
export function resolveCodevalancheHourCycleOptions(
  timeFormat: CodevalancheTimeFormat,
): Intl.DateTimeFormatOptions {
  if (timeFormat === "12-hour") return { hourCycle: "h12" }
  if (timeFormat === "24-hour") return { hourCycle: "h23" }
  return {}
}

/** This computer's zone, read from the platform rather than assumed. */
export function resolveCodevalancheSystemTimeZone(): string {
  try {
    return new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
  } catch {
    return "UTC"
  }
}

function toDate(value: Date | string | number): Date | null {
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

function buildFormat(
  presentation: CodevalancheTimePresentation,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const resolved: Intl.DateTimeFormatOptions = {
    ...options,
    ...(presentation.timeZone ? { timeZone: presentation.timeZone } : {}),
  }
  const formattingLocale = resolveCodevalancheFormattingLocale(presentation.locale)
  try {
    return new Intl.DateTimeFormat(formattingLocale, resolved)
  } catch {
    // A rejected zone must not take the timestamp down with it: drop the
    // override and fall back to this computer's zone, which is the honest
    // default anyway.
    return new Intl.DateTimeFormat(formattingLocale, options)
  }
}

export function formatCodevalancheTime(
  value: Date | string | number,
  presentation: CodevalancheTimePresentation,
  options: { readonly seconds?: boolean } = {},
): string {
  const date = toDate(value)
  if (!date) return ""
  return buildFormat(presentation, {
    hour: "numeric",
    minute: "2-digit",
    ...(options.seconds ? { second: "2-digit" } : {}),
    ...resolveCodevalancheHourCycleOptions(presentation.timeFormat),
  }).format(date)
}

/**
 * Format an hour that is already expressed in the user's local-time bucket.
 * The synthetic instant is pinned to UTC so the presentation time zone cannot
 * shift the bucket a second time; locale digits/day periods and hour cycle are
 * still provided by the canonical Intl formatter.
 */
export function formatCodevalancheHourBucket(
  value: number | null | undefined,
  presentation: CodevalancheTimePresentation,
): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return ""
  const hour = ((Math.floor(value) % 24) + 24) % 24
  return formatCodevalancheTime(
    new Date(Date.UTC(2026, 0, 1, hour)),
    { ...presentation, timeZone: "UTC" },
  )
}

export function formatCodevalancheDate(
  value: Date | string | number,
  presentation: CodevalancheTimePresentation,
  options: { readonly month?: "short" | "long" | "numeric"; readonly year?: boolean } = {},
): string {
  const date = toDate(value)
  if (!date) return ""
  return buildFormat(presentation, {
    day: "numeric",
    month: options.month ?? "short",
    ...(options.year === false ? {} : { year: "numeric" }),
  }).format(date)
}

/**
 * The day of the week alone ("Thu", "joi", "木"), in the interface language and
 * this computer's zone. Meant for a moment inside the coming week, where the
 * weekday names it without ambiguity; pair it with `formatCodevalancheTime`.
 */
export function formatCodevalancheWeekday(
  value: Date | string | number,
  presentation: CodevalancheTimePresentation,
  options: { readonly weekday?: "narrow" | "short" | "long" } = {},
): string {
  const date = toDate(value)
  if (!date) return ""
  return buildFormat(presentation, { weekday: options.weekday ?? "short" }).format(date)
}

/**
 * A moment as people say it: "tomorrow, 9:00", "Friday, 17:00", and the date
 * once the weekday alone no longer names it.
 */
export function formatCodevalancheNearDateTime(
  value: Date | string | number,
  presentation: CodevalancheTimePresentation,
  nowMs: number = Date.now(),
): string {
  const date = toDate(value)
  if (!date) return ""
  const dayOf = (moment: Date | number) => {
    const parts = new Intl.DateTimeFormat("en-US", {
      year: "numeric", month: "numeric", day: "numeric", timeZone: presentation.timeZone ?? resolveCodevalancheSystemTimeZone(),
    }).formatToParts(moment)
    const read = (type: string) => Number(parts.find((part) => part.type === type)?.value)
    return Date.UTC(read("year"), read("month") - 1, read("day")) / 86_400_000
  }
  const gap = dayOf(date) - dayOf(nowMs)
  const day = Math.abs(gap) <= 1
    ? new Intl.RelativeTimeFormat(resolveCodevalancheFormattingLocale(presentation.locale), { numeric: "auto" }).format(gap, "day")
    : Math.abs(gap) < 7
      ? formatCodevalancheWeekday(date, presentation, { weekday: "long" })
      : formatCodevalancheDate(date, presentation, { year: false })
  return `${day}, ${formatCodevalancheTime(date, presentation)}`
}

export function formatCodevalancheDateTime(
  value: Date | string | number,
  presentation: CodevalancheTimePresentation,
  options: { readonly seconds?: boolean; readonly month?: "short" | "long" | "numeric"; readonly year?: boolean } = {},
): string {
  const date = toDate(value)
  if (!date) return ""
  return buildFormat(presentation, {
    day: "numeric",
    month: options.month ?? "short",
    ...(options.year === false ? {} : { year: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
    ...(options.seconds ? { second: "2-digit" } : {}),
    ...resolveCodevalancheHourCycleOptions(presentation.timeFormat),
  }).format(date)
}

/**
 * The full absolute time, including the zone, for a tooltip.
 *
 * The zone name is part of the string because this is the value a user quotes
 * into a bug report, and a bare "09:14" is not quotable across a support
 * boundary.
 */
export function formatCodevalancheAbsoluteTime(
  value: Date | string | number,
  presentation: CodevalancheTimePresentation,
): string {
  const date = toDate(value)
  if (!date) return ""
  return buildFormat(presentation, {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "short",
    ...resolveCodevalancheHourCycleOptions(presentation.timeFormat),
  }).format(date)
}

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

export type CodevalancheRelativeTime = {
  /** "3 minutes ago" — plural-correct in the interface language. */
  readonly label: string
  /** The exact time, for the tooltip. Always present when the input parsed. */
  readonly exact: string
  /** False when the input could not be parsed; both strings are then empty. */
  readonly valid: boolean
}

/**
 * Relative time stays automatic, with the absolute time in the tooltip.
 *
 * The setting does not offer "relative vs absolute" because the useful answer
 * is both: the list reads at a glance, and hovering gives the value a user can
 * actually act on. Past seven days the label becomes the absolute date, since
 * "43 days ago" is arithmetic the reader should not have to do.
 */
export function describeCodevalancheRelativeTime(
  value: Date | string | number,
  presentation: CodevalancheTimePresentation,
  translator: CodevalancheTranslator,
  nowMs: number = Date.now(),
): CodevalancheRelativeTime {
  const date = toDate(value)
  if (!date) return { label: "", exact: "", valid: false }
  const exact = formatCodevalancheAbsoluteTime(date, presentation)
  const elapsed = nowMs - date.getTime()

  if (elapsed <= -MINUTE_MS) {
    const ahead = -elapsed
    if (Math.floor(ahead / DAY_MS) > 7) return { label: formatCodevalancheDate(date, presentation), exact, valid: true }
    const unit = ahead < HOUR_MS ? "minute" : ahead < DAY_MS ? "hour" : "day"
    const count = Math.floor(ahead / (unit === "minute" ? MINUTE_MS : unit === "hour" ? HOUR_MS : DAY_MS))
    const label = new Intl.RelativeTimeFormat(resolveCodevalancheFormattingLocale(presentation.locale), { numeric: "always" }).format(count, unit)
    return { label, exact, valid: true }
  }
  if (elapsed < MINUTE_MS) return { label: translator.t("time.relative.now"), exact, valid: true }
  if (elapsed < HOUR_MS) {
    const count = Math.floor(elapsed / MINUTE_MS)
    return { label: translator.t("time.relative.minutesAgo", { count }), exact, valid: true }
  }
  if (elapsed < DAY_MS) {
    const count = Math.floor(elapsed / HOUR_MS)
    return { label: translator.t("time.relative.hoursAgo", { count }), exact, valid: true }
  }
  const days = Math.floor(elapsed / DAY_MS)
  if (days <= 7) {
    return { label: translator.t("time.relative.daysAgo", { count: days }), exact, valid: true }
  }
  return { label: formatCodevalancheDate(date, presentation), exact, valid: true }
}

/**
 * The legacy appearance vocabulary, projected FROM this setting.
 *
 * `theme-state`'s `timestampFormat` predates the Language and time section and
 * is still read by surfaces this work does not own. It is now a one-way
 * projection target, not a second place a user can set the clock: the settings
 * file is the only writable authority, and this function is the only bridge.
 */
export function projectCodevalancheTimeFormatToTimestampFormat(
  timeFormat: CodevalancheTimeFormat,
): "locale" | "12-hour" | "24-hour" {
  return timeFormat === "system" ? "locale" : timeFormat
}
