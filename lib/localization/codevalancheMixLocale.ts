import type { CodevalanchePlainTextKey } from "./codevalancheEnglishTexts.ts"
import {
  CODEVALANCHE_DEFAULT_UI_LOCALE, isCodevalancheUiLocaleTag, type CodevalancheUiLocaleTag,
} from "./codevalancheLocaleCatalog.ts"
import { readLoadedCodevalancheLocale } from "./codevalancheLoadedLocale.ts"
import { matchCodevalancheSystemLocale } from "./codevalancheSystemLocaleMatch.ts"

// The standalone build injects only its Romanian entries from texts/ro/studio.json.
// Studio itself uses the existing language registry; never import its loaders here.
declare const __MIX_STANDALONE_RO__: Readonly<Record<string, string>> | undefined
const standaloneRo = typeof __MIX_STANDALONE_RO__ === "undefined" ? undefined : __MIX_STANDALONE_RO__

function activeTag(locale: string) {
  return isCodevalancheUiLocaleTag(locale) ? locale
    : matchCodevalancheSystemLocale(locale)?.tag ?? CODEVALANCHE_DEFAULT_UI_LOCALE
}

export function readMixText(tag: CodevalancheUiLocaleTag, key: CodevalanchePlainTextKey): string {
  const value = readLoadedCodevalancheLocale(tag)?.messages[key]
    ?? (tag === "ro" ? standaloneRo?.[key] : undefined)
    ?? readLoadedCodevalancheLocale("en")?.messages[key]
  return typeof value === "string" && value.trim() ? value : key
}

type RecordingKey<T> = T extends `studio.mix.record.${infer K}` ? K : never
type RecordKey = RecordingKey<CodevalanchePlainTextKey>
export type RecordWords = (key: RecordKey) => string

// Keep callback identity while recording. A late registration is visible on the next read.
const recording = new Map<CodevalancheUiLocaleTag, RecordWords>()

export function recordWords(locale: string): RecordWords {
  const tag = activeTag(locale)
  const cached = recording.get(tag)
  if (cached) return cached
  const read: RecordWords = key => readMixText(tag, `studio.mix.record.${key}`)
  recording.set(tag, read)
  return read
}
