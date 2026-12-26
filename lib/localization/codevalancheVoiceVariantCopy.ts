import { translateCodevalancheSettings as settingsT } from "./codevalancheSettingsLocalization.ts"

const TRANSLATED = ["whisper-large-v3-turbo-q5", "whisper-large-v3-q5", "whisper-small-q5"] as const

/** The catalog's words for a speech engine, in the reader's language. */
export function localizeCodevalancheVoiceVariant<Variant extends { readonly id: string; readonly label: string; readonly summary: string; readonly languageNotes: string; readonly speedNote: string }>(
  variant: Variant,
): Variant {
  const id = TRANSLATED.find((translated) => translated === variant.id)
  if (!id) return variant
  // Named in full, so the Studio does not load the list of every settings key at its start.
  return {
    ...variant,
    label: settingsT(`settings.voice.models.${id}.label`),
    summary: settingsT(`settings.voice.models.${id}.summary`),
    languageNotes: settingsT(`settings.voice.models.${id}.languageNotes`),
    speedNote: settingsT(`settings.voice.models.${id}.speedNote`),
  }
}

/** Why a speech engine cannot be downloaded, in the reader's language. */
export function localizeCodevalancheVoiceGate(code: "digest-uncaptured" | null): string | null {
  switch (code) {
    case null: return null
    case "digest-uncaptured": return settingsT("settings.voice.checksumUnavailable", {
      command: "scripts/capture-codevalanche-voice-model-digests.mjs",
    })
  }
}
