import { presentApplicationError, type ApplicationErrorInfo } from "../../../../lib/errors/applicationError.ts"
import {
  getCodevalancheLocalizationSnapshot,
  getCodevalancheLocalizationServerSnapshot,
} from "../../../../lib/localization/codevalancheLocalizationRuntime.ts"
import type { CodevalancheMessageValues } from "../../../../lib/localization/codevalancheLocaleMessages.ts"
import type { CodevalancheStudioLocaleKey } from "../../../../lib/localization/codevalancheStudioLocaleKeys.ts"
import {
  describeCodevalancheDesktopRateLimitReset,
  formatCodevalancheDesktopRateLimitWindow,
} from "../../../../lib/desktop/limits/index.ts"

export function readCodevalancheLimitErrorTranslator() {
  return (typeof window === "undefined"
    ? getCodevalancheLocalizationServerSnapshot()
    : getCodevalancheLocalizationSnapshot()).translator
}

/** Context is translated only after the common model has selected the safe error key. */
export function presentCodevalancheLimitError(
  info: ApplicationErrorInfo,
  context?: { key: Extract<CodevalancheStudioLocaleKey, `studio.limits.${string}`>; values?: CodevalancheMessageValues },
): string {
  const translator = readCodevalancheLimitErrorTranslator()
  return presentApplicationError(info, (key) => key === "errors.limits.exceeded" && context
    ? translator.t(context.key, context.values)
    : translator.t(key))
}

export function localizeCodevalancheLimitErrorWindow(rateLimitType: string | null): string {
  const translator = readCodevalancheLimitErrorTranslator()
  const window = formatCodevalancheDesktopRateLimitWindow(rateLimitType)
  if (window === "unknown") {
    const label = translator.t("studio.context.limit.window")
    return translator.locale === "en" ? label.toLowerCase() : label
  }
  const name = window === "5-hour" ? translator.t("settings.providers.duration.fiveHour")
    : window === "weekly" ? translator.t("settings.providers.duration.weekly") : window
  return translator.t("studio.limits.window", { window: name })
}

/** Keep the existing reset classification and exact machine timestamp; translate only its sentence. */
export function localizeCodevalancheLimitErrorReset(resetsAtUnixSeconds: number | null, nowMs: number): string {
  const reset = describeCodevalancheDesktopRateLimitReset({ resetsAtUnixSeconds, nowMs })
  if (reset.kind === "unknown" || !reset.absolute) return ""
  const translator = readCodevalancheLimitErrorTranslator()
  const key = reset.kind === "today" ? "studio.limits.resetsTodayAt"
    : reset.kind === "passed" ? "studio.limits.resetPassed" : "studio.limits.resetsAt"
  return translator.t(key, { time: reset.kind === "today" ? reset.absolute.slice(-5) : reset.absolute })
}
