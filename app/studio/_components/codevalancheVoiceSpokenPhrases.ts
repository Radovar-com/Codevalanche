/**
 * The short sentences hands-free mode says itself, in the language the person
 * is SPEAKING — the engine's detected language, which need not be the UI's.
 *
 * Studio bundles load as soon as a turn's language is known. Their English
 * fallback is available while they load. Languages offered only for speech
 * have a small, synchronous set of cues so the first acknowledgement is ready.
 */
import type { CodevalancheVoiceSpokenPhrases } from "../../../lib/contracts/voice/codevalancheVoiceSpokenPhrasesContract.ts"
import { getCodevalancheLocaleBundle, loadCodevalancheLocaleBundle } from "../../../lib/localization/codevalancheLocaleBundleRegistry.ts"
import { CODEVALANCHE_DEFAULT_UI_LOCALE, type CodevalancheUiLocaleTag } from "../../../lib/localization/codevalancheLocaleCatalog.ts"
import { matchCodevalancheSystemLocale } from "../../../lib/localization/codevalancheLocaleResolution.ts"
import { getCodevalancheVoiceOnlyPhrases, type CodevalancheVoiceProgressKind } from "../../../lib/localization/codevalancheVoiceOnlyPhrases.ts"

export const CODEVALANCHE_VOICE_SPOKEN_PHRASE_KEYS = {
  detailsOnScreen: "studio.remaining.voiceMode.spoken.detailsOnScreen",
  doneDetailsOnScreen: "studio.remaining.voiceMode.spoken.doneDetailsOnScreen",
} as const satisfies Record<keyof CodevalancheVoiceSpokenPhrases, string>

function spokenLocale(languageTag: string | null | undefined): CodevalancheUiLocaleTag {
  return (languageTag ? matchCodevalancheSystemLocale(languageTag)?.tag : null) ?? CODEVALANCHE_DEFAULT_UI_LOCALE
}

function phrase(tag: CodevalancheUiLocaleTag, key: string): string | null {
  const message = getCodevalancheLocaleBundle(tag)?.messages[key]
  return typeof message === "string" && message.trim() ? message : null
}

export function resolveCodevalancheVoiceSpokenPhrases(languageTag: string | null | undefined): CodevalancheVoiceSpokenPhrases {
  const voiceOnly = getCodevalancheVoiceOnlyPhrases(languageTag)
  if (voiceOnly) return voiceOnly.spoken
  const tag = spokenLocale(languageTag)
  const read = (key: string) => phrase(tag, key) ?? phrase(CODEVALANCHE_DEFAULT_UI_LOCALE, key) ?? ""
  return {
    detailsOnScreen: read(CODEVALANCHE_VOICE_SPOKEN_PHRASE_KEYS.detailsOnScreen),
    doneDetailsOnScreen: read(CODEVALANCHE_VOICE_SPOKEN_PHRASE_KEYS.doneDetailsOnScreen),
  }
}

export function preloadCodevalancheVoiceSpokenPhrases(languageTag: string | null | undefined): Promise<void> {
  if (getCodevalancheVoiceOnlyPhrases(languageTag)) return Promise.resolve()
  return loadCodevalancheLocaleBundle(spokenLocale(languageTag)).then(() => {}, () => {})
}

/** What the agent is doing, as hands-free says it while it works (owner, 30 Oct 2026). */
export type { CodevalancheVoiceProgressKind }
/** In the order they are made ready: "thinking" first, it is the one a turn needs soonest. */
export const CODEVALANCHE_VOICE_PROGRESS_KINDS: readonly CodevalancheVoiceProgressKind[] = ["thinking", "reading", "editing", "running", "web", "browser"]

/** The short sentences said by the loop itself, without the agent (stage 2). */
export type CodevalancheVoiceCuePhrases = {
  /** Said the moment a turn ends, rotating so the same one is not heard twice in a row. */
  readonly acknowledgements: readonly string[]
  /** Said once when a turn has been working for 15 s and nothing better can be said. */
  readonly stillWorking: string
  /** Said now and then during a long turn: what the agent is doing. */
  readonly progress: Readonly<Record<CodevalancheVoiceProgressKind, string>>
}

export const CODEVALANCHE_VOICE_CUE_PHRASE_KEYS = {
  acknowledgements: [1, 2, 3, 4].map(index => `studio.remaining.voiceMode.spoken.acknowledge${index}`),
  stillWorking: "studio.remaining.voiceMode.spoken.stillWorking",
  progress: {
    thinking: "studio.remaining.voiceMode.spoken.progressThinking",
    reading: "studio.remaining.voiceMode.spoken.progressReading",
    editing: "studio.remaining.voiceMode.spoken.progressEditing",
    running: "studio.remaining.voiceMode.spoken.progressRunning",
    web: "studio.remaining.voiceMode.spoken.progressWeb",
    browser: "studio.remaining.voiceMode.spoken.progressBrowser",
  },
} as const

export function resolveCodevalancheVoiceCuePhrases(languageTag: string | null | undefined): CodevalancheVoiceCuePhrases {
  const voiceOnly = getCodevalancheVoiceOnlyPhrases(languageTag)
  if (voiceOnly) return voiceOnly.cues
  const tag = spokenLocale(languageTag)
  const read = (key: string) => phrase(tag, key) ?? phrase(CODEVALANCHE_DEFAULT_UI_LOCALE, key) ?? ""
  return {
    acknowledgements: CODEVALANCHE_VOICE_CUE_PHRASE_KEYS.acknowledgements.map(read).filter(Boolean),
    stillWorking: read(CODEVALANCHE_VOICE_CUE_PHRASE_KEYS.stillWorking),
    progress: Object.fromEntries(CODEVALANCHE_VOICE_PROGRESS_KINDS.map(kind => [kind, read(CODEVALANCHE_VOICE_CUE_PHRASE_KEYS.progress[kind])])) as Record<CodevalancheVoiceProgressKind, string>,
  }
}
