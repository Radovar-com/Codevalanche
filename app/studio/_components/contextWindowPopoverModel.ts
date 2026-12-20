import type { CodevalancheMessageValues } from "../../../lib/localization/codevalancheLocaleMessages.ts"
import type { CodevalancheStudioLocaleKey } from "../../../lib/localization/codevalancheStudioLocaleKeys.ts"
import { translateCodevalancheStudio } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { formatCodevalancheCompactTokens } from "../../../lib/localization/codevalancheDisplayFormat.ts"
import { getCodevalancheTimePresentation } from "../../../lib/localization/codevalancheLocalePresentationRef.ts"
import {
  formatCodevalancheDate,
  formatCodevalancheDateTime,
  formatCodevalancheTime,
  formatCodevalancheWeekday,
  type CodevalancheTimePresentation,
} from "../../../lib/localization/codevalancheTimeFormat.ts"
import {
  classifyProviderRateLimitWindow,
  readProviderRateLimitWindow,
  type ProviderRateLimitWindowSnapshot,
} from "../settings/_components/anthropicUsageCardModel.ts"

/**
 * What the composer's context popover says, computed where a test can run it.
 *
 * The popover reads like Claude Code's own: "Session limit · Resets in 2 hr
 * 54 min · 20%", "Weekly · all models · Resets Thu 10:00 PM · 7%", one thin
 * bar each. Every word comes from the Studio bundles and every time from the
 * shared formatters, so the same rows read naturally in all 17 languages.
 * Numbers stay provider-reported: a window the provider did not send is not
 * rendered, and a percentage too old to describe now is marked as such.
 */

type StudioTranslate = (key: CodevalancheStudioLocaleKey, values?: CodevalancheMessageValues) => string

/** The fill every bar in the popover uses while the reading is current. */
export const CONTEXT_POPOVER_BAR_FILL = "var(--codevalanche-group-blue)"

export type ContextPopoverLimitRow = {
  /** "Session limit", "Weekly · all models", "Weekly · Fable", … */
  label: string
  /** "Resets in 2 hr 54 min", "Resets Thu 10:00 PM"; null when unusable. */
  resetText: string | null
  /** "20%"; null when the provider reported no percentage. */
  percentText: string | null
  /** Bounded 0-100 for the bar; null when unreported. */
  percentValue: number | null
  /** The percentage is a past observation, not the present. */
  isStale: boolean
  /** Tooltip naming when a stale percentage was last reported. */
  staleTitle: string | null
  tone: "ok" | "warning" | "danger" | "unknown"
}

const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS

function describeContextPopoverLimitLabel(
  windowName: string | null | undefined,
  windowMinutes: number | null,
  translate: StudioTranslate = translateCodevalancheStudio,
): string {
  const window = classifyProviderRateLimitWindow(windowName, windowMinutes)
  switch (window.kind) {
    case "fiveHour": return translate("studio.context.limit.session")
    case "weeklyAllModels": return translate("studio.context.limit.weeklyAllModels")
    case "weeklyModel": return translate("studio.context.limit.weeklyModel", { model: window.model })
    case "weekly": return translate("studio.context.limit.weekly")
    // A name the provider chose stays the provider's; only its absence is ours to word.
    case "named": return window.name === "unknown" ? translate("studio.context.limit.window") : window.name
  }
}

/**
 * Claude Code's spelling: under a day away, a countdown ("Resets in 2 hr 54
 * min"); within the coming week, the weekday and time ("Resets Thu 10:00 PM");
 * further out, the date. A reset already past, or unreadable, says nothing
 * rather than a time that looks current.
 */
export function describeContextPopoverLimitReset(
  resetsAtUnixSeconds: number | null | undefined,
  nowMs: number,
  translate: StudioTranslate = translateCodevalancheStudio,
  presentation: CodevalancheTimePresentation = getCodevalancheTimePresentation(),
): string | null {
  if (typeof resetsAtUnixSeconds !== "number" || !Number.isFinite(resetsAtUnixSeconds)) return null
  const resetMs = resetsAtUnixSeconds * 1_000
  if (!Number.isFinite(resetMs) || resetMs <= nowMs) return null
  const deltaMinutes = Math.max(1, Math.round((resetMs - nowMs) / MINUTE_MS))
  if (deltaMinutes < 60) return translate("studio.context.limit.resetsInMinutes", { minutes: deltaMinutes })
  if (deltaMinutes < 24 * 60) {
    const hours = Math.floor(deltaMinutes / 60)
    const minutes = deltaMinutes % 60
    return minutes === 0
      ? translate("studio.context.limit.resetsInHours", { hours })
      : translate("studio.context.limit.resetsInHoursMinutes", { hours, minutes })
  }
  const time = formatCodevalancheTime(resetMs, presentation)
  // Inside seven days the weekday names exactly one moment; at seven days or
  // more the same weekday could also mean later today, so the date is used.
  if (resetMs - nowMs < 7 * DAY_MS) {
    return translate("studio.context.limit.resetsOnWeekday", { day: formatCodevalancheWeekday(resetMs, presentation), time })
  }
  return translate("studio.context.limit.resetsOnDate", { date: formatCodevalancheDate(resetMs, presentation, { year: false }), time })
}

/** Every provider-reported window, one row each, in the provider's own order. */
export function buildContextPopoverLimitRows(input: {
  windows: readonly ProviderRateLimitWindowSnapshot[] | null | undefined
  nowMs: number
  translate?: StudioTranslate
  presentation?: CodevalancheTimePresentation
}): ContextPopoverLimitRow[] {
  const translate = input.translate ?? translateCodevalancheStudio
  const presentation = input.presentation ?? getCodevalancheTimePresentation()
  const rows: ContextPopoverLimitRow[] = []
  for (const window of input.windows ?? []) {
    if (!window || typeof window !== "object") continue
    const reading = readProviderRateLimitWindow(window, input.nowMs)
    const resetText = describeContextPopoverLimitReset(window.resetsAt, input.nowMs, translate, presentation)
    if (reading.percent === null && resetText === null) continue
    const minutes = typeof window.windowMinutes === "number" && Number.isFinite(window.windowMinutes)
      ? window.windowMinutes
      : null
    rows.push({
      label: describeContextPopoverLimitLabel(window.windowName, minutes, translate),
      resetText,
      percentText: reading.percent === null
        ? null
        : translate("studio.context.limit.percent", { percent: Math.round(reading.percent) }),
      percentValue: reading.percent,
      isStale: reading.isStale,
      staleTitle: reading.isStale && reading.observedAt !== null
        ? translate("studio.context.limit.staleTitle", {
            time: formatCodevalancheDateTime(reading.observedAt, presentation, { year: false }),
          })
        : null,
      tone: reading.tone,
    })
  }
  return rows
}

/** A stale reading keeps a neutral bar: it has no evidence for any grade. */
export function resolveContextPopoverBarFill(row: Pick<ContextPopoverLimitRow, "tone" | "isStale">): string {
  if (row.isStale) return "color-mix(in srgb, var(--cv-fg-muted) 55%, transparent)"
  if (row.tone === "danger") return "var(--cv-danger)"
  if (row.tone === "warning") return "var(--cv-warning)"
  return CONTEXT_POPOVER_BAR_FILL
}

/**
 * F5: "Auto-compact at 520k · 321k left" — the token count at which the
 * harness's own automatic compaction starts, as the harness reported it
 * (Codex: a limit its own `config/read` names). #141 (12 Oct 2026): Claude
 * Code names none; where it compacted on its own before is learned and reads
 * "Auto-compact near 367k (learned) · 12k left". Neither: null, and the row
 * says nothing. RETIRED HERE: "Auto-compact threshold: unknown", a row that
 * told the reader nothing they could act on.
 */
export function describeContextAutoCompactThreshold(input: {
  activeContextTokens: number | null | undefined
  autoCompactThresholdTokens: number | null | undefined
  autoCompactThresholdSource?: "learned" | null
  translate?: StudioTranslate
}): string | null {
  const threshold = input.autoCompactThresholdTokens
  const active = input.activeContextTokens
  const translate = input.translate ?? translateCodevalancheStudio
  if (typeof threshold !== "number" || !Number.isSafeInteger(threshold) || threshold <= 0) return null
  const at = formatContextCompactTokens(threshold)
  const learned = input.autoCompactThresholdSource === "learned"
  if (typeof active !== "number" || !Number.isFinite(active) || active < 0) {
    return translate(learned ? "studio.context.autoCompactLearnedAt" : "studio.context.autoCompactAt", { threshold: at })
  }
  return translate(learned ? "studio.context.autoCompactLearnedAtRemaining" : "studio.context.autoCompactAtRemaining",
    { threshold: at, tokens: formatContextCompactTokens(threshold - active) })
}

/** "617.2k" / "1M" — the popover's compact token spelling; exact counts stay in the aria label. #141: shared with the compaction marker. */
export function formatContextCompactTokens(tokens: number): string {
  return formatCodevalancheCompactTokens(tokens)
}
