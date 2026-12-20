"use client"

import type {
  CodevalancheMessageValues,
  CodevalancheTranslator,
} from "./codevalancheLocaleMessages.ts"
import type { CodevalancheStudioLocaleKey } from "./codevalancheStudioLocaleKeys.ts"
import { formatCodevalancheVisibleFailureSentence, type CodevalancheFailureText } from "../core/codevalancheFailureDisplay.ts"
export type { CodevalancheStudioLocaleKey } from "./codevalancheStudioLocaleKeys.ts"
import {
  getCodevalancheLocalizationServerSnapshot,
  getCodevalancheLocalizationSnapshot,
  useCodevalancheLocalization,
} from "./codevalancheLocalizationRuntime.ts"
import { getCodevalancheTimePresentation } from "./codevalancheLocalePresentationRef.ts"
import { resolveCodevalancheHourCycleOptions } from "./codevalancheTimeFormat.ts"

export type CodevalancheStudioMessage = Readonly<{
  key: CodevalancheStudioLocaleKey
  values?: CodevalancheMessageValues
}>

/**
 * Raw external text, Codevalanche-owned copy kept semantic until render, or a
 * failure already worded for the reader (#191): its sentence, with the
 * machine's own text apart for a collapsed Details.
 */
export type CodevalancheStudioDisplayMessage = string | CodevalancheStudioMessage | CodevalancheFailureText

export function createCodevalancheStudioMessage(
  key: CodevalancheStudioLocaleKey,
  values?: CodevalancheMessageValues,
): CodevalancheStudioMessage {
  return values ? { key, values } : { key }
}

function readCanonicalTranslator(): CodevalancheTranslator {
  return typeof window === "undefined"
    ? getCodevalancheLocalizationServerSnapshot().translator
    : getCodevalancheLocalizationSnapshot().translator
}

/**
 * Audit UI-13 (26 Sep 2026): the locale Studio formats dates and numbers in --
 * the interface language the person chose, not the OS/WebView default.
 */
export function readCodevalancheStudioFormattingLocale(): string {
  return readCanonicalTranslator().formattingLocale
}

export function translateCodevalancheStudio(
  key: CodevalancheStudioLocaleKey,
  values?: CodevalancheMessageValues,
): string {
  return readCanonicalTranslator().t(key, values)
}

export function translateCodevalancheStudioMessage(
  message: CodevalancheStudioMessage,
  translator: CodevalancheTranslator = readCanonicalTranslator(),
): string {
  return translator.t(message.key, message.values)
}

export function isCodevalancheStudioMessage(
  value: CodevalancheStudioDisplayMessage,
): value is CodevalancheStudioMessage {
  return typeof value === "object" && value !== null && "key" in value
}

/** #191: a failure the code already worded in the reader's language (sentence, code line, details). */
export function isCodevalancheStudioFailureDisplay(
  value: CodevalancheStudioDisplayMessage,
): value is CodevalancheFailureText {
  return typeof value === "object" && value !== null && "sentence" in value
}

export function translateCodevalancheStudioDisplayMessage(
  message: CodevalancheStudioDisplayMessage,
  translator: CodevalancheTranslator = readCanonicalTranslator(),
): string {
  const sentence = isCodevalancheStudioFailureDisplay(message) ? message.sentence : isCodevalancheStudioMessage(message)
    ? translator.t(message.key, message.values)
    : message
  return formatCodevalancheVisibleFailureSentence(sentence, () => translator.t("studio.failure.actionFailed"))
}

export function useCodevalancheStudioLocalization(): Readonly<{
  translator: CodevalancheTranslator
  t: (key: CodevalancheStudioLocaleKey, values?: CodevalancheMessageValues) => string
}> {
  const { translator } = useCodevalancheLocalization()
  return {
    translator,
    t: (key, values) => translator.t(key, values),
  }
}

export function formatCodevalancheStudioNumber(
  value: number,
  translator: CodevalancheTranslator = readCanonicalTranslator(),
): string {
  try {
    return new Intl.NumberFormat(translator.formattingLocale).format(value)
  } catch {
    return String(value)
  }
}

export function formatCodevalancheStudioDateTime(
  value: Date | string | number,
  translator: CodevalancheTranslator = readCanonicalTranslator(),
  timeZone?: string,
): string {
  const date = value instanceof Date ? value : new Date(value)
  if (!Number.isFinite(date.getTime())) return String(value)
  try {
    return new Intl.DateTimeFormat(translator.formattingLocale, {
      dateStyle: "medium",
      timeStyle: "short",
      ...resolveCodevalancheHourCycleOptions(getCodevalancheTimePresentation().timeFormat),
      ...(timeZone ? { timeZone } : {}),
    }).format(date)
  } catch {
    return date.toISOString()
  }
}
