import type { CodevalancheDesktopAutomationTrigger } from "./codevalancheDesktopAutomationTypes.ts"
import { formatCodevalancheTime, type CodevalancheTimePresentation } from "../localization/codevalancheTimeFormat.ts"
import type { CodevalancheTranslator } from "../localization/codevalancheLocaleMessages.ts"

const DEFAULT_SCHEDULE_TIME = { hour: 9, minute: 0 } as const
const CATCH_UP_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
const OFFSET_SEARCH_STEP_MS = 15 * 60 * 1000
const MINUTE_MS = 60 * 1000
const MAX_ZONE_OFFSET_MS = 14 * 60 * 60 * 1000

interface WallTime {
  readonly year: number
  readonly month: number
  readonly day: number
  readonly hour: number
  readonly minute: number
}

interface ZonedParts extends WallTime {
  readonly second: number
  readonly isoWeekday: number
}

const WEEKDAY_LABELS: Record<number, string> = {
  1: "Mondays",
  2: "Tuesdays",
  3: "Wednesdays",
  4: "Thursdays",
  5: "Fridays",
  6: "Saturdays",
  7: "Sundays",
}

const WEEKDAY_TO_ISO: Record<string, number> = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7,
}

const formatters = new Map<string, Intl.DateTimeFormat>()

/**
 * DST policy: nonexistent wall-clock slots fire at the next valid instant on
 * that local day. Repeated wall-clock slots fire once, at the first occurrence.
 * Hourly is the exception: it is "every real hour at local minute M", so the
 * spring gap never adds a run and the repeated autumn hour never loses one.
 */
export function nextRunAfter(
  trigger: CodevalancheDesktopAutomationTrigger,
  nowMs: number,
  timeZone: string,
): number | null {
  if (trigger.type === "manual") {
    return null
  }

  if (trigger.preset === "hourly") {
    const minute = parseScheduleTime(trigger.time, { hour: 0, minute: 0 }).minute
    return nextHourlyRunAfter(minute, nowMs, timeZone)
  }

  const time = parseScheduleTime(trigger.time, DEFAULT_SCHEDULE_TIME)
  const parts = getZonedParts(nowMs, timeZone)

  if (trigger.preset === "daily") {
    return nextDailyRunAfter({ ...parts, ...time }, nowMs, timeZone)
  }

  if (trigger.preset === "weekdays") {
    return nextWeekdayRunAfter({ ...parts, ...time }, nowMs, timeZone)
  }

  if (trigger.preset === "weekly") {
    return nextWeeklyRunAfter(
      { ...parts, ...time },
      normalizeIsoWeekday(trigger.weekday),
      nowMs,
      timeZone,
    )
  }

  throw new TypeError(`Unsupported automation schedule preset: ${String(trigger.preset)}`)
}

export function isDue(
  trigger: CodevalancheDesktopAutomationTrigger,
  lastRunMs: number | null,
  nowMs: number,
  timeZone: string,
): boolean {
  if (trigger.type === "manual") {
    return false
  }

  const sinceMs = lastRunMs ?? nowMs - CATCH_UP_WINDOW_MS
  return missedSlots(trigger, sinceMs, nowMs, timeZone).length > 0
}

export function missedSlots(
  trigger: CodevalancheDesktopAutomationTrigger,
  sinceMs: number,
  nowMs: number,
  timeZone: string,
): number[] {
  if (trigger.type === "manual" || nowMs <= sinceMs) {
    return []
  }

  const capMs = nowMs - CATCH_UP_WINDOW_MS
  const lowerBoundMs = Math.max(sinceMs, capMs)
  const searchAfterMs = Math.max(sinceMs, capMs - 1)
  const slots: number[] = []
  let cursor = nextRunAfter(trigger, searchAfterMs, timeZone)

  while (cursor !== null && cursor <= nowMs) {
    if (cursor > sinceMs && cursor >= lowerBoundMs) {
      slots.push(cursor)
    }
    cursor = nextRunAfter(trigger, cursor, timeZone)
  }

  return slots
}

export function pickCatchUpSlot(missed: number[], nowMs: number): number | null {
  const capMs = nowMs - CATCH_UP_WINDOW_MS
  for (let index = missed.length - 1; index >= 0; index -= 1) {
    const slot = missed[index]
    if (slot !== undefined && slot >= capMs && slot <= nowMs) {
      return slot
    }
  }
  return null
}

export function detectClockJump(
  prevTickMs: number,
  nowMs: number,
  expectedIntervalMs: number,
  toleranceMs: number,
): "none" | "forward" | "backward" {
  const elapsedMs = nowMs - prevTickMs
  if (elapsedMs > expectedIntervalMs + toleranceMs) {
    return "forward"
  }
  if (elapsedMs < expectedIntervalMs - toleranceMs) {
    return "backward"
  }
  return "none"
}

export function describeSchedule(
  trigger: CodevalancheDesktopAutomationTrigger,
  _timeZone: string,
  display?: { readonly translator: Pick<CodevalancheTranslator, "t">; readonly presentation: CodevalancheTimePresentation },
): string {
  if (display) {
    const t = display.translator.t
    if (trigger.type === "manual") return t("studio.remaining.manualRunOnDemand")
    if (trigger.preset === "hourly") return t("studio.remaining.hourly")
    const time = formatCodevalancheScheduleTime(trigger.time, display.presentation)
    if (trigger.preset === "daily") return `${t("studio.remaining.daily")} · ${time}`
    if (trigger.preset === "weekdays") return `${t("studio.remaining.weekdays")} · ${time}`
    if (trigger.preset === "weekly") {
      const weekday = listCodevalancheScheduleWeekdays(display.presentation)[normalizeIsoWeekday(trigger.weekday) - 1]!.label
      return `${t("studio.remaining.weekly")} · ${weekday} ${time}`
    }
    return t("studio.remaining.automation.invalidSchedule")
  }
  if (trigger.type === "manual") {
    return "Manual"
  }

  if (trigger.preset === "hourly") {
    return "Hourly"
  }

  const time = formatTime(parseScheduleTime(trigger.time, DEFAULT_SCHEDULE_TIME))
  if (trigger.preset === "daily") {
    return `Daily at ${time}`
  }
  if (trigger.preset === "weekdays") {
    return `Weekdays at ${time}`
  }

  if (trigger.preset === "weekly") {
    const weekday = WEEKDAY_LABELS[normalizeIsoWeekday(trigger.weekday)]
    return `Weekly · ${weekday} ${time}`
  }

  return "Invalid schedule"
}

/** HH:mm is already a wall-clock schedule, not an instant in this UI's zone. */
export function formatCodevalancheScheduleTime(time: string | undefined, presentation: CodevalancheTimePresentation): string {
  const wall = parseScheduleTime(time, DEFAULT_SCHEDULE_TIME)
  return formatCodevalancheTime(new Date(Date.UTC(2026, 0, 1, wall.hour, wall.minute)), { ...presentation, timeZone: "UTC" })
}

/** Monday to Sunday: the days a schedule has a run. */
export function listCodevalancheScheduleDays(trigger: CodevalancheDesktopAutomationTrigger): readonly boolean[] {
  return Array.from({ length: 7 }, (_, index) => {
    if (trigger.type === "manual") return false
    if (trigger.preset === "weekdays") return index < 5
    if (trigger.preset === "weekly") return index + 1 === normalizeIsoWeekday(trigger.weekday)
    return true
  })
}

/** Localized labels only; the ISO weekday values remain the wire contract. */
export function listCodevalancheScheduleWeekdays(presentation: CodevalancheTimePresentation): readonly { value: string; label: string }[] {
  const formatter = new Intl.DateTimeFormat(presentation.locale, { weekday: "long", timeZone: "UTC" })
  return Array.from({ length: 7 }, (_, day) => ({
    value: String(day + 1),
    label: formatter.format(new Date(Date.UTC(2024, 0, 1 + day))),
  }))
}

/**
 * The first whole-minute instant after `nowMs` whose LOCAL minute is `minute`.
 * Hourly slots are real elapsed hours: mapping wall hours (as daily does)
 * would add a run in the spring gap (03:30 -> 04:00 next to 04:30) and drop
 * the second 03:30 of the autumn overlap.
 */
function nextHourlyRunAfter(
  minute: number,
  nowMs: number,
  timeZone: string,
): number | null {
  const cursor = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS
  // Whole-hour offset changes keep the minute residue, so one jump lands; a
  // sub-hour change (e.g. Lord Howe) falls back to a bounded minute scan.
  const jump = cursor + ((minute - getZonedParts(cursor, timeZone).minute + 60) % 60) * MINUTE_MS
  if (getZonedParts(jump, timeZone).minute === minute) return jump
  for (let step = 0; step < 3 * 60; step += 1) {
    const candidate = cursor + step * MINUTE_MS
    if (getZonedParts(candidate, timeZone).minute === minute) return candidate
  }
  return null
}

function nextDailyRunAfter(
  wall: WallTime,
  nowMs: number,
  timeZone: string,
): number | null {
  let candidateWall: WallTime = wall
  for (let attempts = 0; attempts < 8; attempts += 1) {
    const candidate = wallTimeToInstant(candidateWall, timeZone)
    if (candidate !== null && candidate > nowMs) {
      return candidate
    }
    candidateWall = addWallDays(candidateWall, 1)
  }
  return null
}

function nextWeekdayRunAfter(
  wall: WallTime,
  nowMs: number,
  timeZone: string,
): number | null {
  let candidateWall: WallTime = wall
  for (let attempts = 0; attempts < 10; attempts += 1) {
    const candidateWeekday = isoWeekdayForWallDate(candidateWall)
    const candidate = candidateWeekday <= 5
      ? wallTimeToInstant(candidateWall, timeZone)
      : null
    if (candidate !== null && candidate > nowMs) {
      return candidate
    }
    candidateWall = addWallDays(candidateWall, 1)
  }
  return null
}

function nextWeeklyRunAfter(
  wall: WallTime,
  targetWeekday: number,
  nowMs: number,
  timeZone: string,
): number | null {
  let candidateWall: WallTime = wall
  for (let attempts = 0; attempts < 10; attempts += 1) {
    const candidateWeekday = isoWeekdayForWallDate(candidateWall)
    const candidate = candidateWeekday === targetWeekday
      ? wallTimeToInstant(candidateWall, timeZone)
      : null
    if (candidate !== null && candidate > nowMs) {
      return candidate
    }
    candidateWall = addWallDays(candidateWall, 1)
  }
  return null
}

function wallTimeToInstant(wall: WallTime, timeZone: string): number | null {
  const targetUtcMs = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute)
  const exactMatches: number[] = []

  for (
    let offsetMs = -MAX_ZONE_OFFSET_MS;
    offsetMs <= MAX_ZONE_OFFSET_MS;
    offsetMs += OFFSET_SEARCH_STEP_MS
  ) {
    const candidateMs = targetUtcMs - offsetMs
    const parts = getZonedParts(candidateMs, timeZone)
    if (isSameWallMinute(parts, wall)) {
      exactMatches.push(candidateMs)
    }
  }

  if (exactMatches.length > 0) {
    return Math.min(...exactMatches)
  }

  let nextValidMs: number | null = null
  const startMs = targetUtcMs - MAX_ZONE_OFFSET_MS
  const endMs = targetUtcMs + MAX_ZONE_OFFSET_MS
  const targetMinute = minuteOfDay(wall)

  for (let candidateMs = startMs; candidateMs <= endMs; candidateMs += 60 * 1000) {
    const parts = getZonedParts(candidateMs, timeZone)
    if (
      parts.year === wall.year &&
      parts.month === wall.month &&
      parts.day === wall.day &&
      minuteOfDay(parts) > targetMinute
    ) {
      nextValidMs = candidateMs
      break
    }
  }

  return nextValidMs
}

function getZonedParts(epochMs: number, timeZone: string): ZonedParts {
  const partMap: Record<string, string> = {}
  for (const part of getFormatter(timeZone).formatToParts(new Date(epochMs))) {
    if (part.type !== "literal") {
      partMap[part.type] = part.value
    }
  }

  return {
    year: Number(partMap.year),
    month: Number(partMap.month),
    day: Number(partMap.day),
    hour: Number(partMap.hour),
    minute: Number(partMap.minute),
    second: Number(partMap.second),
    isoWeekday: WEEKDAY_TO_ISO[partMap.weekday ?? "Mon"] ?? 1,
  }
}

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  const existing = formatters.get(timeZone)
  if (existing) {
    return existing
  }

  const formatter = new Intl.DateTimeFormat("en-US", {
    calendar: "gregory",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
    minute: "2-digit",
    month: "2-digit",
    numberingSystem: "latn",
    second: "2-digit",
    timeZone,
    weekday: "short",
    year: "numeric",
  })
  formatters.set(timeZone, formatter)
  return formatter
}

function parseScheduleTime(
  value: string | undefined,
  fallback: { readonly hour: number; readonly minute: number },
) {
  if (!value) {
    return fallback
  }

  const match = /^(\d{1,2})(?::(\d{2}))?$/.exec(value.trim())
  if (!match) {
    return fallback
  }

  const hour = Number(match[1])
  const minute = Number(match[2] ?? "0")
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return fallback
  }

  return { hour, minute }
}

function normalizeIsoWeekday(value: number | undefined): number {
  if (value === undefined || !Number.isInteger(value) || value < 1 || value > 7) {
    return 1
  }
  return value
}

function addWallDays(wall: WallTime, days: number): WallTime {
  return wallFromUtcMs(Date.UTC(wall.year, wall.month - 1, wall.day + days, wall.hour, wall.minute))
}

function wallFromUtcMs(epochMs: number): WallTime {
  const date = new Date(epochMs)
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    hour: date.getUTCHours(),
    minute: date.getUTCMinutes(),
  }
}

function isoWeekdayForWallDate(wall: WallTime): number {
  const day = new Date(Date.UTC(wall.year, wall.month - 1, wall.day)).getUTCDay()
  return day === 0 ? 7 : day
}

function isSameWallMinute(left: WallTime, right: WallTime): boolean {
  return (
    left.year === right.year &&
    left.month === right.month &&
    left.day === right.day &&
    left.hour === right.hour &&
    left.minute === right.minute
  )
}

function minuteOfDay(wall: WallTime): number {
  return wall.hour * 60 + wall.minute
}

function formatTime(time: { readonly hour: number; readonly minute: number }): string {
  return `${String(time.hour).padStart(2, "0")}:${String(time.minute).padStart(2, "0")}`
}
