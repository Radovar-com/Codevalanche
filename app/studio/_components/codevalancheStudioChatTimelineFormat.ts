import { formatCodevalancheDuration as formatSharedDuration, formatCodevalancheBytes as formatSharedBytes } from "../../../lib/localization/codevalancheDisplayFormat.ts"
// Shared time/size formatters for the Codevalanche Studio chat timeline cards.

import type { CodevalancheTimestampFormat } from "@/lib/ui/theme-state.ts"
import { readCodevalancheStudioFormattingLocale } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { getCodevalancheTimePresentation } from "../../../lib/localization/codevalancheLocalePresentationRef.ts"
import { resolveCodevalancheHourCycleOptions } from "../../../lib/localization/codevalancheTimeFormat.ts"

/**
 * Audit UI-13 (26 Sep 2026): message times are written in the interface
 * language the person chose; `undefined` meant the OS/WebView locale. Any
 * failure (a harness without the runtime) falls back to that default.
 */
function resolveStudioInterfaceLocale(): string | undefined {
  try {
    return readCodevalancheStudioFormattingLocale() || undefined
  } catch {
    return undefined
  }
}

/**
 * `locale` deliberately omits `hour12`: the user's browser/OS decides the
 * hour cycle, while the two explicit modes pin it regardless of locale.
 */
export function getCodevalancheTimestampFormatOptions(
  timestampFormat: CodevalancheTimestampFormat,
  includeSeconds: boolean,
): Intl.DateTimeFormatOptions {
  return {
    hour: "numeric",
    minute: "2-digit",
    ...(includeSeconds ? { second: "2-digit" as const } : {}),
    ...(timestampFormat === "locale" ? {} : { hour12: timestampFormat === "12-hour" }),
  }
}

/**
 * "Worked for …" / "Failed after …". From an hour on it reads in hours and
 * minutes: a seven-hour run printed "Worked for 438m 55s", a number to decode
 * rather than a duration. Seconds stop mattering at that scale and are dropped.
 */
export function formatDuration(durationMs: number) {
  return formatSharedDuration(durationMs)
}

// Lot G — G1 (UI-13 remainder): a size in the interface language's units and decimals
// ("1,5 MB", "12 ko", "12 кБ"), not a fixed "1.5 MB". Bytes use the narrow unit:
// the short one reads "512 byte" in English.
export function formatCodevalancheStudioByteSize(sizeBytes: number, options: { readonly minimumKilobytes?: boolean } = {}) {
  // Decimal like every other file or download size (owner decision 3 Oct 2026).
  return formatSharedBytes(sizeBytes, { ...options, locale: resolveStudioInterfaceLocale(), base: 1000 })
}

export function formatAttachmentSize(sizeBytes: number) {
  return formatCodevalancheStudioByteSize(sizeBytes, { minimumKilobytes: true }) // Lot G — G1 (UI-13 remainder)
}

// Lot G — G1 (UI-13 remainder): a clock time in the interface language; `toLocaleTimeString()`
// with no locale meant the OS/WebView one, as message times did before UI-13.
export function formatCodevalancheStudioClockTime(value: string | number | Date) {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  return date.toLocaleTimeString(resolveStudioInterfaceLocale(), resolveCodevalancheHourCycleOptions(getCodevalancheTimePresentation().timeFormat))
}

export function formatChatTimestamp(value: string, timestampFormat: CodevalancheTimestampFormat = "locale") {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat(resolveStudioInterfaceLocale(), {
    month: "short",
    day: "numeric",
    year: "numeric",
    ...getCodevalancheTimestampFormatOptions(timestampFormat, false),
  }).format(date)
}

export function formatChatHoverTimestamp(value: string, timestampFormat: CodevalancheTimestampFormat = "locale") {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    return ""
  }
  const isOlderThanOneDay = Date.now() - date.getTime() >= 24 * 60 * 60 * 1000

  // The year rides along inside the older-than-a-day branch — a date in another
  // year is always older than a day — and only when it differs from today's.
  // "Jul 30, 8:41 AM" for a message from LAST July reads exactly like one from
  // this July, and the year was reachable only by hovering, so a transcript that
  // crosses New Year understated its own age. Within the current year the year
  // is implied, and printing it everywhere would lengthen every row to fix a few.
  return new Intl.DateTimeFormat(resolveStudioInterfaceLocale(), {
    ...(isOlderThanOneDay ? { month: "short" as const, day: "numeric" as const, ...(date.getFullYear() !== new Date().getFullYear() ? { year: "numeric" as const } : {}) } : {}),
    ...getCodevalancheTimestampFormatOptions(timestampFormat, false),
  }).format(date)
}
