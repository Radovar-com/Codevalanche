import type { CodevalancheSettingsLocaleKey } from "./codevalancheEnglishTexts.ts"

export type { CodevalancheSettingsLocaleKey } from "./codevalancheEnglishTexts.ts"

export type CodevalancheSettingsTranslationKey = CodevalancheSettingsLocaleKey
  | "time.relative.now"
  | "time.relative.minutesAgo"
  | "time.relative.hoursAgo"
  | "time.relative.daysAgo"

export { asCodevalancheSettingsTranslationKey } from "./codevalancheSettingsTranslationKey.ts"
