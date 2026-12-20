import type {
  CodevalancheMessageValues,
  CodevalancheTranslator,
} from "./codevalancheLocaleMessages.ts"
import type { CodevalancheSettingsTranslationKey } from "./codevalancheSettingsLocaleKeys.ts"
import {
  describeCodevalancheRelativeTime,
  formatCodevalancheDate,
  formatCodevalancheHourBucket,
  formatCodevalancheTime,
} from "./codevalancheTimeFormat.ts"
import {
  getCodevalancheLocalizationServerSnapshot,
  getCodevalancheLocalizationSnapshot,
} from "./codevalancheLocalizationRuntime.ts"

/**
 * Resource lookup for Settings helpers that are not React components.
 *
 * The Settings panel itself subscribes through `useCodevalancheLocalization`,
 * so a locale change rerenders the tree. This function reads that same
 * canonical runtime snapshot during each render or event; it does not own or
 * cache a second locale value.
 */
export function translateCodevalancheSettings(
  key: CodevalancheSettingsTranslationKey,
  values?: CodevalancheMessageValues,
): string {
  const snapshot = typeof window === "undefined"
    ? getCodevalancheLocalizationServerSnapshot()
    : getCodevalancheLocalizationSnapshot()
  return snapshot.translator.t(key, values)
}

/** The same UI locale as Settings copy, for locale-sensitive UI search. */
export function readCodevalancheSettingsFormattingLocale(): string {
  return (typeof window === "undefined"
    ? getCodevalancheLocalizationServerSnapshot()
    : getCodevalancheLocalizationSnapshot()).translator.formattingLocale
}

export type CodevalancheSettingsMessage = Readonly<{
  key: CodevalancheSettingsTranslationKey
  values?: CodevalancheMessageValues
}>

export function createCodevalancheSettingsMessage(
  key: CodevalancheSettingsTranslationKey,
  values?: CodevalancheMessageValues,
): CodevalancheSettingsMessage {
  return values ? { key, values } : { key }
}

export function translateCodevalancheSettingsMessage(
  message: CodevalancheSettingsMessage,
  translator?: CodevalancheTranslator,
): string {
  return translator
    ? translator.t(message.key, message.values)
    : translateCodevalancheSettings(message.key, message.values)
}

/** Relative Settings timestamps use the canonical locale, clock, and plurals. */
export function formatCodevalancheSettingsRelativeTime(
  value: Date | string | number,
  nowMs: number = Date.now(),
): string {
  const snapshot = typeof window === "undefined"
    ? getCodevalancheLocalizationServerSnapshot()
    : getCodevalancheLocalizationSnapshot()
  return describeCodevalancheRelativeTime(
    value,
    snapshot.presentation,
    snapshot.translator,
    nowMs,
  ).label
}

export function formatCodevalancheSettingsDate(
  value: Date | string | number,
  options: { readonly month?: "short" | "long" | "numeric"; readonly year?: boolean } = {},
): string {
  const snapshot = typeof window === "undefined"
    ? getCodevalancheLocalizationServerSnapshot()
    : getCodevalancheLocalizationSnapshot()
  return formatCodevalancheDate(value, snapshot.presentation, options)
}

export function formatCodevalancheSettingsTime(
  value: Date | string | number,
): string {
  const snapshot = typeof window === "undefined"
    ? getCodevalancheLocalizationServerSnapshot()
    : getCodevalancheLocalizationSnapshot()
  return formatCodevalancheTime(value, snapshot.presentation)
}

export function formatCodevalancheSettingsHourBucket(
  value: number | null | undefined,
  timestampFormat: "locale" | "12-hour" | "24-hour",
): string {
  const snapshot = typeof window === "undefined"
    ? getCodevalancheLocalizationServerSnapshot()
    : getCodevalancheLocalizationSnapshot()
  return formatCodevalancheHourBucket(value, {
    ...snapshot.presentation,
    timeFormat: timestampFormat === "locale" ? "system" : timestampFormat,
  })
}
