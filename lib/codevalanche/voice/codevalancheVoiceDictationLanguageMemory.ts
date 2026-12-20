/**
 * The dictation language this profile last CONFIRMED, so the next live
 * dictation with Settings > Voice on "detect" starts in it (interim words
 * included) instead of waiting for the engine to name one.
 *
 * VERSIONED KEY (owner, 12 Oct 2026). Until then the value was written after a
 * single detection on a single phrase, and whisper names Portuguese for a
 * second of Romanian often enough that "pt" was stored and every later session
 * started -- and stayed -- in Portuguese. The new value is written only for a
 * language a session confirmed (`codevalancheVoiceLiveDictation.ts`), under a
 * new key; the old key is never read again and is removed when seen.
 */

import { readCodevalancheLiveDictationSubtag } from "./codevalancheVoiceLiveDictation.ts"

export const CODEVALANCHE_VOICE_DICTATION_LANGUAGE_MEMORY_KEY = "codevalanche.voice.dictation.confirmedLanguage.v2"

/** Written by the one-detection rule; never trusted again. */
export const CODEVALANCHE_VOICE_DICTATION_LANGUAGE_RETIRED_KEYS: readonly string[] = [
  "codevalanche.voice.dictation.lastDetectedLanguage",
]

type LanguageMemoryScope = { localStorage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> } | undefined

function forgetRetired(storage: Pick<Storage, "removeItem">): void {
  for (const key of CODEVALANCHE_VOICE_DICTATION_LANGUAGE_RETIRED_KEYS) {
    try {
      storage.removeItem(key)
    } catch {
      // A stale value nobody reads is harmless.
    }
  }
}

export function readCodevalancheRememberedDictationLanguage(scope: LanguageMemoryScope): string | null {
  try {
    const storage = scope?.localStorage
    if (!storage) return null
    forgetRetired(storage)
    return readCodevalancheLiveDictationSubtag(storage.getItem(CODEVALANCHE_VOICE_DICTATION_LANGUAGE_MEMORY_KEY))
  } catch {
    return null
  }
}

export function rememberCodevalancheDictationLanguage(scope: LanguageMemoryScope, tag: string): void {
  const subtag = readCodevalancheLiveDictationSubtag(tag)
  if (!subtag) return
  try {
    const storage = scope?.localStorage
    if (!storage) return
    storage.setItem(CODEVALANCHE_VOICE_DICTATION_LANGUAGE_MEMORY_KEY, subtag)
    forgetRetired(storage)
  } catch {
    // A profile without storage detects again next time; nothing else changes.
  }
}

/**
 * The language the last voice CONVERSATION was held in, so the next one
 * starts in it.
 *
 * Owner, 11 Nov 2026: "although I was speaking Romanian, I once got an answer
 * in English, something like 'got it'". Voice mode's own short sentences (the
 * acknowledgement said the instant a turn ends, "still working") are prepared
 * before anyone has spoken, and the acknowledgement of the FIRST turn sounds
 * before that turn is even transcribed. They were prepared in the interface's
 * language, English on his computer, and turned Romanian only from the second
 * turn on.
 *
 * Written only for a language the agent itself answered in (its spoken block
 * names it), which is as confirmed as a conversation's language gets; a guess
 * of the speech engine on one short phrase is never stored (see the note on
 * the dictation key above for what that cost).
 */
export const CODEVALANCHE_VOICE_CONVERSATION_LANGUAGE_MEMORY_KEY = "codevalanche.voice.conversation.language.v1"

export function readCodevalancheRememberedConversationLanguage(scope: LanguageMemoryScope): string | null {
  try {
    return readCodevalancheLiveDictationSubtag(scope?.localStorage?.getItem(CODEVALANCHE_VOICE_CONVERSATION_LANGUAGE_MEMORY_KEY))
  } catch {
    return null
  }
}

export function rememberCodevalancheConversationLanguage(scope: LanguageMemoryScope, tag: string): void {
  const subtag = readCodevalancheLiveDictationSubtag(tag)
  if (!subtag) return
  try {
    scope?.localStorage?.setItem(CODEVALANCHE_VOICE_CONVERSATION_LANGUAGE_MEMORY_KEY, subtag)
  } catch {
    // A profile without storage starts in the interface's language next time; nothing else changes.
  }
}
