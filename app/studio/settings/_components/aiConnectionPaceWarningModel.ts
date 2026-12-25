import type { translateCodevalancheStudio } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { computeCodevalancheSubscriptionPace, splitCodevalancheSubscriptionDuration } from "../../_components/codevalancheSubscriptionPace.ts"
import { formatAnthropicUsageWindowLabel, readProviderRateLimitWindow, type ProviderRateLimitWindowSnapshot } from "./anthropicUsageCardModel.ts"

/** Claude Code shows its own meter from this share used; under it a pace is still noise. */
const PACE_WARNING_FROM_USED_PERCENT = 70

/**
 * "Weekly for all models: at this pace it runs out in 3h, before it resets"
 * (owner, 23 Dec 2026, as on Anthropic's usage page). Computed from the windows
 * Claude Code reported; an old reading, or one with no reset, warns of nothing.
 * With several windows running out, the first to end speaks.
 */
export function describeAiConnectionPaceWarning(windows: readonly ProviderRateLimitWindowSnapshot[], nowMs: number, t: typeof translateCodevalancheStudio): string | null {
  let first: { minutes: number; label: string } | null = null
  for (const window of windows) {
    const { percent, observedAt, isStale } = readProviderRateLimitWindow(window, nowMs)
    if (percent === null || observedAt === null || isStale || percent < PACE_WARNING_FROM_USED_PERCENT) continue
    const windowMinutes = window.windowMinutes ?? null
    const projection = computeCodevalancheSubscriptionPace({ usedPercent: percent, resetsAtUnixSeconds: window.resetsAt, windowMinutes, nowMs })?.projection
    if (projection?.kind !== "runsOut" || first && first.minutes <= projection.minutes) continue
    first = { minutes: projection.minutes, label: formatAnthropicUsageWindowLabel(window.windowName, windowMinutes) }
  }
  if (!first) return null
  const { kind, ...parts } = splitCodevalancheSubscriptionDuration(first.minutes)
  return t("studio.subscriptions.pace.warning", { window: first.label, duration: t(`studio.subscriptions.duration.${kind}`, parts) })
}
