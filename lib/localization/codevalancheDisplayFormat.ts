import { getCodevalancheTimePresentation } from "./codevalancheLocalePresentationRef.ts"
import { resolveCodevalancheFormattingLocale } from "./codevalancheLocaleCatalog.ts"

function formattingLocale(locale?: string): string {
  if (locale) return locale
  return resolveCodevalancheFormattingLocale(getCodevalancheTimePresentation().locale)
}

let calendarDisplayFormatters: {
  locale: string; date: Intl.DateTimeFormat; month: Intl.DateTimeFormat; integer: Intl.NumberFormat
} | null = null

function readCalendarDisplayFormatters(locale?: string) {
  const resolved = formattingLocale(locale)
  if (!calendarDisplayFormatters || calendarDisplayFormatters.locale !== resolved) {
    // One current-locale set, shared across a calendar grid's cells.
    calendarDisplayFormatters = {
      locale: resolved,
      date: new Intl.DateTimeFormat(resolved, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC", calendar: "gregory" }),
      month: new Intl.DateTimeFormat(resolved, { month: "short", timeZone: "UTC", calendar: "gregory" }),
      integer: new Intl.NumberFormat(resolved, { useGrouping: true, maximumFractionDigits: 0 }),
    }
  }
  return calendarDisplayFormatters
}

/** A caller-rounded quantity, not a technical identifier such as an exit code. */
export function formatCodevalancheGroupedInteger(value: number, options: { locale?: string } = {}): string {
  if (!Number.isFinite(value)) return "—"
  try { return readCalendarDisplayFormatters(options.locale).integer.format(value) }
  catch { return String(value) }
}

/** A Gregorian ISO calendar day; never reinterpret it as local UTC midnight. */
export function formatCodevalancheCalendarDate(value: string, options: { locale?: string } = {}): string {
  if (typeof value !== "string") return value
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim())
  if (!match) return value
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3])
  const date = new Date(Date.UTC(2000, month - 1, day))
  date.setUTCFullYear(year)
  if (year === 0 || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return value
  try { return readCalendarDisplayFormatters(options.locale).date.format(date) }
  catch { return value }
}

export function formatCodevalancheCalendarMonth(monthIndex: number, options: { locale?: string } = {}): string | null {
  if (!Number.isInteger(monthIndex) || monthIndex < 0 || monthIndex > 11) return null
  try { return readCalendarDisplayFormatters(options.locale).month.format(new Date(Date.UTC(2000, monthIndex, 1))) }
  catch { return null }
}

/**
 * Byte quantities, with rounding carried into the next unit. Binary (1024) by
 * default; `base: 1000` for download and artifact sizes, so the figure matches
 * the catalog and the publisher (Hugging Face, release feeds). `wholeFromTen`
 * drops the decimal once a value reaches 10 (574 MB next to 1.5 kB).
 */
export function formatCodevalancheBytes(bytes: number, options: {
  locale?: string; minimumKilobytes?: boolean; asciiUnits?: boolean; fixedUnit?: "byte"; longUnits?: boolean; minimumFractionDigits?: number
  base?: 1000 | 1024; wholeFromTen?: boolean; smallFractionDigits?: number
} = {}): string {
  const safe = Number.isFinite(bytes) ? Math.max(0, bytes) : 0
  const base = options.base ?? 1024
  const units = ["byte", "kilobyte", "megabyte", "gigabyte", "terabyte", "petabyte"]
  const ascii = ["B", "KB", "MB", "GB", "TB", "PB"]
  const minimumFractionDigits = options.minimumFractionDigits ?? 0
  const digitsFor = (amount: number, unit: number) => Math.max(minimumFractionDigits, unit === 0 || (options.wholeFromTen && amount >= 10) ? 0 : (options.smallFractionDigits ?? 1))
  let index = options.minimumKilobytes && safe < base ? 1 : 0
  let value = index === 1 ? Math.max(1, safe / base) : safe
  while (!options.fixedUnit && value >= base && index < units.length - 1) { value /= base; index += 1 }
  let digits = digitsFor(value, index)
  if (!options.fixedUnit && Number(value.toFixed(digits)) >= base && index < units.length - 1) {
    value /= base; index += 1; digits = digitsFor(value, index)
  }
  const locale = formattingLocale(options.locale)
  try {
    if (index === 0 && !options.longUnits) return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(value)} B`
    if (options.asciiUnits) return `${new Intl.NumberFormat(locale, { minimumFractionDigits, maximumFractionDigits: Math.max(digits, minimumFractionDigits) }).format(value)} ${ascii[index]}`
    return new Intl.NumberFormat(locale, {
      style: "unit", unit: units[index], unitDisplay: options.longUnits ? "long" : index === 0 ? "narrow" : "short", minimumFractionDigits, maximumFractionDigits: digits,
    }).format(value)
  } catch { return `${Number(value.toFixed(digits))} ${ascii[index]}` }
}

/** Timers truncate elapsed seconds; clock and compact displays share that arithmetic. */
export function formatCodevalancheDuration(milliseconds: number, options: { locale?: string; style?: "compact" | "clock"; omitZeroTail?: boolean } = {}): string {
  const seconds = Math.floor(Math.max(0, Number.isFinite(milliseconds) ? milliseconds : 0) / 1000)
  const locale = formattingLocale(options.locale)
  if (options.style === "clock") {
    const minutes = new Intl.NumberFormat(locale, { useGrouping: false }).format(Math.floor(seconds / 60))
    const rest = new Intl.NumberFormat(locale, { useGrouping: false, minimumIntegerDigits: 2 }).format(seconds % 60)
    return `${minutes}:${rest}`
  }
  const unit = (value: number, name: "day" | "hour" | "minute" | "second", fallback: string) => {
    try { return new Intl.NumberFormat(locale, { style: "unit", unit: name, unitDisplay: "narrow", maximumFractionDigits: value > 0 && value < 1 ? 1 : 0 }).format(value) }
    catch { return `${value}${fallback}` }
  }
  if (seconds >= 172800) return `${unit(Math.floor(seconds / 86400), "day", "d")} ${unit(Math.floor((seconds % 86400) / 3600), "hour", "h")}`
  if (seconds >= 3600 && options.omitZeroTail && seconds % 3600 < 60) return unit(Math.floor(seconds / 3600), "hour", "h")
  if (seconds >= 3600) return `${unit(Math.floor(seconds / 3600), "hour", "h")} ${unit(Math.floor((seconds % 3600) / 60), "minute", "m")}`
  if (seconds >= 60 && options.omitZeroTail && seconds % 60 === 0) return unit(Math.floor(seconds / 60), "minute", "m")
  if (seconds >= 60) return `${unit(Math.floor(seconds / 60), "minute", "m")} ${unit(seconds % 60, "second", "s")}`
  return unit(seconds === 0 && milliseconds > 0 ? milliseconds / 1000 : seconds, "second", "s")
}

/** A whole count in the person's number format ("10,000", "10.000", "10 000"). */
export function formatCodevalancheCount(value: number, locale?: string): string {
  return new Intl.NumberFormat(formattingLocale(locale), { maximumFractionDigits: 0 }).format(value)
}

/**
 * "617.2k" / "1M": a token count at a glance -- the context popover, and (#141)
 * a compaction's before and after ("367k → 10k"). Exact counts stay in labels
 * read aloud.
 */
export function formatCodevalancheCompactTokens(tokens: number): string {
  const value = Math.max(0, Math.round(tokens))
  const locale = formattingLocale()
  const format = (amount: number, digits: number) => new Intl.NumberFormat(locale, {
    useGrouping: false, minimumFractionDigits: digits, maximumFractionDigits: digits,
  }).format(amount)
  if (value >= 1_000_000) {
    const millions = value / 1_000_000
    return `${format(millions, millions >= 10 || Number.isInteger(millions) ? 0 : 1)}M`
  }
  if (value >= 1_000) {
    const thousands = value / 1_000
    return `${format(thousands, thousands >= 100 ? 0 : 1)}k`
  }
  return format(value, 0)
}
