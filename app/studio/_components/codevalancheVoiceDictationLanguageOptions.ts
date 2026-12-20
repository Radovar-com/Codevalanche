import {
  CODEVALANCHE_VOICE_DICTATION_LANGUAGE_AUTO,
  CODEVALANCHE_VOICE_DICTATION_LANGUAGES,
} from "../../../lib/desktop/voice/index.ts"
import { translateCodevalancheSettings as settingsT } from "../../../lib/localization/codevalancheSettingsLocalization.ts"

export type CodevalancheVoiceDictationLanguageChoice = {
  readonly value: string
  readonly label: string
}

/**
 * The spoken-language menu: detection first, then the languages by endonym.
 *
 * ONLY THE FIRST ENTRY IS TRANSLATED. The rest are the names each language
 * gives itself, and those do not change with the interface language: someone
 * looking for Romana finds the same word whether the app is in English or in
 * Japanese. Translating them would put seventeen copies of the same sixteen
 * names into the bundles and make the list harder to scan, not easier.
 */
export function describeCodevalancheVoiceDictationLanguageOptions(): readonly CodevalancheVoiceDictationLanguageChoice[] {
  return [
    {
      value: CODEVALANCHE_VOICE_DICTATION_LANGUAGE_AUTO,
      label: settingsT("settings.voice.detectAutomatically"),
    },
    ...CODEVALANCHE_VOICE_DICTATION_LANGUAGES.map((entry) => ({
      value: entry.value,
      label: entry.endonym,
    })),
  ]
}
