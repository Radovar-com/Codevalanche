import { CODEVALANCHE_ENGLISH_TEXTS, isCodevalancheStudioTextKey } from "./codevalancheEnglishTexts.ts"

export type { CodevalancheStudioLocaleKey } from "./codevalancheEnglishTexts.ts"

export const CODEVALANCHE_STUDIO_LOCALE_KEYS = Object.keys(CODEVALANCHE_ENGLISH_TEXTS).filter(isCodevalancheStudioTextKey)
