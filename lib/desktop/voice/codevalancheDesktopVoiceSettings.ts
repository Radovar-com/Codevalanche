/**
 * Settings > Voice, as the settings file keeps it.
 *
 * WHY IN settings.json AND NOT IN THE WINDOW'S STORAGE (audit V-10, owner
 * decision 2026-09-23). Where the voice goes, the language it is decoded in and
 * how replies are read aloud used to live in three separate localStorage keys
 * of one window. None of them followed the account, none of them was touched by
 * "Restore defaults", and the route decided where the user's audio was
 * uploaded — the one voice preference that most needs a durable, visible home.
 * They now live here, per account, beside every other preference, and a legacy
 * window's keys are migrated once (`migrateCodevalancheVoiceLegacyBrowserPreferences`).
 *
 * THE KEYBOARD SHORTCUT IS NOT HERE. Voice mode's chord is an ordinary row of
 * the keyboard registry (`voice-mode` in `lib/ui/keyboard-shortcuts.ts`), so
 * it is changed, conflict-checked and restored by the one keymap authority.
 *
 * PARSING IS TOTAL. A missing, partial or corrupt block yields a fully typed
 * value with the shipped defaults per field; nothing here throws.
 */

import {
  CODEVALANCHE_VOICE_DEFAULT_CLOUD_FALLBACK,
  CODEVALANCHE_VOICE_DEFAULT_ROUTE,
  CODEVALANCHE_VOICE_DICTATION_LANGUAGE_STORAGE_KEY,
  CODEVALANCHE_VOICE_DEFAULT_DICTATION_LANGUAGE,
  CODEVALANCHE_VOICE_ENGINE_PREFERENCE_STORAGE_KEY,
  parseCodevalancheVoiceDictationLanguage,
  parseCodevalancheVoiceEnginePreference,
  parseCodevalancheVoiceCloudRecipient,
  parseCodevalancheVoiceRoute,
  resolveCodevalancheVoiceRouteFromLegacyPreference,
  type CodevalancheVoiceCloudRecipient,
  type CodevalancheVoiceRoute,
} from "../../codevalanche/voice/codevalancheVoiceTranscriptionContract.ts"
import {
  CODEVALANCHE_VOICE_CONVERSATION_DEFAULT_OPTIONS,
  CODEVALANCHE_VOICE_TURN_END_SILENCE_MAX_MS,
  CODEVALANCHE_VOICE_TURN_END_SILENCE_MIN_MS,
  clampCodevalancheVoiceTurnEndSilenceMs,
} from "../../codevalanche/voice/codevalancheVoiceConversationOptions.ts"
import {
  CODEVALANCHE_VOICE_SPEECH_RATE_DEFAULT,
  CODEVALANCHE_VOICE_SPEECH_RATE_MAX,
  CODEVALANCHE_VOICE_SPEECH_RATE_MIN,
} from "../../codevalanche/voice/codevalancheVoiceSpeechSynthesis.ts"

/**
 * The slider ranges Settings > Voice offers ARE the ranges the voice-mode loop
 * and the speaker honour, re-exported rather than restated so a slider can
 * never offer a value the loop would silently clamp.
 */
export const CODEVALANCHE_DESKTOP_VOICE_SPEAKING_RATE_MIN = CODEVALANCHE_VOICE_SPEECH_RATE_MIN
export const CODEVALANCHE_DESKTOP_VOICE_SPEAKING_RATE_MAX = CODEVALANCHE_VOICE_SPEECH_RATE_MAX
export const CODEVALANCHE_DESKTOP_VOICE_TURN_END_SILENCE_MIN_MS = CODEVALANCHE_VOICE_TURN_END_SILENCE_MIN_MS
export const CODEVALANCHE_DESKTOP_VOICE_TURN_END_SILENCE_MAX_MS = CODEVALANCHE_VOICE_TURN_END_SILENCE_MAX_MS

export type CodevalancheDesktopVoiceSettings = {
  /** Where speech is turned into text: this computer, Groq, or OpenAI. */
  readonly route: CodevalancheVoiceRoute
  /**
   * With `route: "local"` only: use the user's cloud key when this computer has
   * no speech engine. Shown in Settings only when such a key exists.
   * True only together with `cloudFallbackChosen`.
   */
  readonly cloudFallback: boolean
  /**
   * Set when the person turned the fallback on or off themselves. It was on
   * by default until 24 Nov 2026, and saved blocks hold `true` nobody chose:
   * without this mark the fallback reads as off.
   */
  readonly cloudFallbackChosen?: true
  /**
   * The one provider the fallback was accepted for, when it was accepted in
   * the warning that names it. Only that provider receives the voice. Absent
   * when the fallback is off, or was switched on in Settings (whose text
   * states the order: Groq, then OpenAI).
   */
  readonly cloudFallbackTo?: CodevalancheVoiceCloudRecipient
  /** `"auto"` (detect) or a bare language subtag such as `"ro"`. */
  readonly dictationLanguage: string
  /** Set when the person picked the language themselves (even "auto"); otherwise the app's language is used. */
  readonly dictationLanguageChosen?: true
  /** Voice mode reads replies aloud. Off keeps the listening half working. */
  readonly readRepliesAloud: boolean
  /** The chosen system voice, or `null` to follow the spoken language. */
  readonly voiceURI: string | null
  readonly speakingRate: number
  /** Talking over a spoken reply stops it. */
  readonly stopWhenInterrupted: boolean
  /** Silence that ends a voice-mode turn, in milliseconds. */
  readonly turnEndSilenceMs: number
  /** Present once the pause default migration has run; see the constant below. */
  readonly turnEndSilenceDefaultMigration?: typeof CODEVALANCHE_VOICE_TURN_END_SILENCE_DEFAULT_MIGRATION
  /**
   * Hands-free was first started with the Windows voice on purpose, so it no
   * longer offers the natural voice there; the download stays in Settings > Voice.
   * Present only when true.
   */
  readonly systemVoiceChosen?: true
  /**
   * The microphone dictation records from (a `MediaDeviceInfo.deviceId`),
   * chosen in the microphone's menu. Absent: the system's default microphone.
   * A device that is gone falls back to the default without a word.
   */
  readonly inputDeviceId?: string
  /** Pressing and holding the microphone records; releasing stops. Present only when on. */
  readonly holdToRecord?: true
}

/**
 * The pause default moved from 900 to 700 ms (hands-free stage 2). 900 was
 * the shipped value and "Restore defaults" wrote it out explicitly, so nearly
 * every saved block holds it without anyone having chosen it.
 */
export const CODEVALANCHE_VOICE_TURN_END_SILENCE_DEFAULT_MIGRATION = "20261023-700" as const
const SUPERSEDED_TURN_END_SILENCE_DEFAULT_MS = 900

export function createDefaultCodevalancheDesktopVoiceSettings(): CodevalancheDesktopVoiceSettings {
  return {
    route: CODEVALANCHE_VOICE_DEFAULT_ROUTE,
    cloudFallback: CODEVALANCHE_VOICE_DEFAULT_CLOUD_FALLBACK,
    dictationLanguage: CODEVALANCHE_VOICE_DEFAULT_DICTATION_LANGUAGE,
    readRepliesAloud: true,
    voiceURI: null,
    speakingRate: CODEVALANCHE_VOICE_SPEECH_RATE_DEFAULT,
    stopWhenInterrupted: true,
    turnEndSilenceMs: CODEVALANCHE_VOICE_CONVERSATION_DEFAULT_OPTIONS.turnEndSilenceMs,
    turnEndSilenceDefaultMigration: CODEVALANCHE_VOICE_TURN_END_SILENCE_DEFAULT_MIGRATION,
  }
}

/** Same bounds and the same 0.05 step the speaker honours. */
export function clampCodevalancheDesktopVoiceSpeakingRate(value: unknown): number {
  const rate = typeof value === "number" ? value : Number.NaN
  if (!Number.isFinite(rate)) return CODEVALANCHE_VOICE_SPEECH_RATE_DEFAULT
  return Math.min(
    CODEVALANCHE_VOICE_SPEECH_RATE_MAX,
    Math.max(CODEVALANCHE_VOICE_SPEECH_RATE_MIN, Math.round(rate * 20) / 20),
  )
}

/** A browser device id: an opaque, bounded string. Anything else reads as "the default". */
export function normalizeCodevalancheDesktopVoiceInputDeviceId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= 512 ? trimmed : undefined
}

function normalizeVoiceUri(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= 512 ? value : null
}

/**
 * `=== false` for the two switches that are ON by default, so a block written
 * before a field existed keeps the behaviour those installs already had.
 */
export function normalizeCodevalancheDesktopVoiceSettings(input: unknown): CodevalancheDesktopVoiceSettings {
  const defaults = createDefaultCodevalancheDesktopVoiceSettings()
  if (!input || typeof input !== "object" || Array.isArray(input)) return defaults
  const raw = input as Record<string, unknown>
  const cloudFallback = raw.cloudFallback === true && raw.cloudFallbackChosen === true
  const cloudFallbackTo = cloudFallback ? parseCodevalancheVoiceCloudRecipient(raw.cloudFallbackTo) : null
  return {
    route: raw.route === undefined ? defaults.route : parseCodevalancheVoiceRoute(raw.route),
    cloudFallback,
    dictationLanguage: parseCodevalancheVoiceDictationLanguage(
      typeof raw.dictationLanguage === "string" ? raw.dictationLanguage : null,
    ),
    readRepliesAloud: raw.readRepliesAloud !== false,
    voiceURI: normalizeVoiceUri(raw.voiceURI),
    speakingRate: raw.speakingRate === undefined
      ? defaults.speakingRate
      : clampCodevalancheDesktopVoiceSpeakingRate(raw.speakingRate),
    stopWhenInterrupted: raw.stopWhenInterrupted !== false,
    turnEndSilenceMs: normalizeTurnEndSilenceMs(raw, defaults.turnEndSilenceMs),
    turnEndSilenceDefaultMigration: CODEVALANCHE_VOICE_TURN_END_SILENCE_DEFAULT_MIGRATION,
    ...(raw.cloudFallbackChosen === true ? { cloudFallbackChosen: true as const } : {}),
    ...(cloudFallbackTo ? { cloudFallbackTo } : {}),
    ...(raw.dictationLanguageChosen === true ? { dictationLanguageChosen: true as const } : {}),
    ...(raw.systemVoiceChosen === true ? { systemVoiceChosen: true as const } : {}),
    ...(normalizeCodevalancheDesktopVoiceInputDeviceId(raw.inputDeviceId) ? { inputDeviceId: normalizeCodevalancheDesktopVoiceInputDeviceId(raw.inputDeviceId) } : {}),
    ...(raw.holdToRecord === true ? { holdToRecord: true as const } : {}),
  }
}

/**
 * Once per block: an exact 900 written before the marker is the old
 * default, and becomes the new one. Any other stored pause was chosen and is
 * kept, and so is a 900 chosen after the marker — the marker is written with the
 * first normalized save, so this runs once.
 */
function normalizeTurnEndSilenceMs(raw: Record<string, unknown>, fallback: number): number {
  const stored = raw.turnEndSilenceMs
  if (typeof stored !== "number" || !Number.isFinite(stored)) return fallback
  const migrated = raw.turnEndSilenceDefaultMigration === CODEVALANCHE_VOICE_TURN_END_SILENCE_DEFAULT_MIGRATION
  if (!migrated && stored === SUPERSEDED_TURN_END_SILENCE_DEFAULT_MS) return fallback
  return clampCodevalancheDesktopVoiceTurnEndSilenceMs(stored)
}

/** The loop's own bounds, so a stored pause can never be one it refuses. */
export function clampCodevalancheDesktopVoiceTurnEndSilenceMs(value: number): number {
  return clampCodevalancheVoiceTurnEndSilenceMs(value)
}

// ---------------------------------------------------------------------------
// The one-time move out of browser storage
// ---------------------------------------------------------------------------

/** Where the voice-mode preferences lived before 2026-09-23. */
export const CODEVALANCHE_VOICE_LEGACY_MODE_STORAGE_KEY = "codevalanche.voice.mode.preferences"

/** Every browser-storage key the migration reads, and afterwards removes. */
export const CODEVALANCHE_VOICE_LEGACY_BROWSER_STORAGE_KEYS: readonly string[] = [
  CODEVALANCHE_VOICE_ENGINE_PREFERENCE_STORAGE_KEY,
  CODEVALANCHE_VOICE_DICTATION_LANGUAGE_STORAGE_KEY,
  CODEVALANCHE_VOICE_LEGACY_MODE_STORAGE_KEY,
]

/**
 * The raw strings a window kept, `null` for a key it never wrote. The spelling
 * from before the product rename (`creator.voice.*`) is read as a fallback by
 * the caller, so the values here are whichever of the two was found.
 */
export type CodevalancheVoiceLegacyBrowserPreferences = {
  readonly enginePreference: string | null
  readonly dictationLanguage: string | null
  readonly voiceMode: string | null
}

type LegacyStorage = { getItem(key: string): string | null }

function readLegacyKey(storage: LegacyStorage, key: string): string | null {
  try {
    const current = storage.getItem(key)
    if (typeof current === "string") return current
    const legacySpelling = key.startsWith("codevalanche.") ? `creator.${key.slice("codevalanche.".length)}` : null
    const legacy = legacySpelling ? storage.getItem(legacySpelling) : null
    return typeof legacy === "string" ? legacy : null
  } catch {
    return null
  }
}

/** Reads the three legacy keys; a storage that throws reads as empty. */
export function readCodevalancheVoiceLegacyBrowserPreferences(
  storage: LegacyStorage | null | undefined,
): CodevalancheVoiceLegacyBrowserPreferences {
  if (!storage) return { enginePreference: null, dictationLanguage: null, voiceMode: null }
  return {
    enginePreference: readLegacyKey(storage, CODEVALANCHE_VOICE_ENGINE_PREFERENCE_STORAGE_KEY),
    dictationLanguage: readLegacyKey(storage, CODEVALANCHE_VOICE_DICTATION_LANGUAGE_STORAGE_KEY),
    voiceMode: readLegacyKey(storage, CODEVALANCHE_VOICE_LEGACY_MODE_STORAGE_KEY),
  }
}

export function hasCodevalancheVoiceLegacyBrowserPreferences(
  legacy: CodevalancheVoiceLegacyBrowserPreferences,
): boolean {
  return legacy.enginePreference !== null || legacy.dictationLanguage !== null || legacy.voiceMode !== null
}

/**
 * The settings a legacy window's choices mean today.
 *
 * Routing: `auto` becomes "On this computer" with the cloud fallback ON (the
 * part of Automatic that survives); `local` becomes "On this computer" with it
 * OFF; `provider` becomes "OpenAI". A saved Groq key no longer outranks the
 * engine on this computer — see `CodevalancheVoiceRoute` for why.
 *
 * Voice mode: `muted` is the inverse of "Read replies aloud" and `bargeIn` is
 * "Stop talking when I interrupt"; the rest carries over unchanged. Unreadable
 * JSON contributes nothing, so a corrupt blob costs the defaults, never a throw.
 */
export function migrateCodevalancheVoiceLegacyBrowserPreferences(
  legacy: CodevalancheVoiceLegacyBrowserPreferences,
): CodevalancheDesktopVoiceSettings {
  const selection = resolveCodevalancheVoiceRouteFromLegacyPreference(
    parseCodevalancheVoiceEnginePreference(legacy.enginePreference),
  )
  let mode: Record<string, unknown> = {}
  if (legacy.voiceMode) {
    try {
      const parsed = JSON.parse(legacy.voiceMode) as unknown
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) mode = parsed as Record<string, unknown>
    } catch {
      mode = {}
    }
  }
  return normalizeCodevalancheDesktopVoiceSettings({
    route: selection.route,
    cloudFallback: selection.cloudFallback,
    dictationLanguage: legacy.dictationLanguage ?? undefined,
    readRepliesAloud: mode.muted === true ? false : undefined,
    voiceURI: mode.voiceURI,
    speakingRate: mode.rate,
    stopWhenInterrupted: mode.bargeIn === false ? false : undefined,
    turnEndSilenceMs: mode.turnEndSilenceMs,
  })
}

/**
 * What to do with a legacy window's keys, given the account's settings file.
 *
 *   - no legacy keys                      → nothing.
 *   - the file already has a voice block  → the file wins; drop the keys.
 *   - the file has no voice block         → move the keys in, then drop them.
 *
 * The keys are dropped only after the file holds the answer, so a failed or
 * refused write leaves them for the next attempt. They belong to this window's
 * storage, not to an account: whichever account is signed in when the move
 * first runs receives them, and the next account on this computer starts from
 * the shipped defaults.
 */
export type CodevalancheVoiceSettingsMigrationPlan =
  | { readonly kind: "none" }
  | { readonly kind: "clear-legacy" }
  | { readonly kind: "migrate"; readonly voice: CodevalancheDesktopVoiceSettings }

export function planCodevalancheVoiceSettingsMigration(input: {
  /** `settings.voice` as the settings file holds it; `undefined` when absent. */
  readonly storedVoice: unknown
  readonly legacy: CodevalancheVoiceLegacyBrowserPreferences
}): CodevalancheVoiceSettingsMigrationPlan {
  if (!hasCodevalancheVoiceLegacyBrowserPreferences(input.legacy)) return { kind: "none" }
  if (input.storedVoice !== undefined) return { kind: "clear-legacy" }
  return { kind: "migrate", voice: migrateCodevalancheVoiceLegacyBrowserPreferences(input.legacy) }
}

/** Removes the legacy keys (both spellings). A storage that throws is left as is. */
export function clearCodevalancheVoiceLegacyBrowserPreferences(
  storage: { removeItem(key: string): void } | null | undefined,
): void {
  if (!storage) return
  for (const key of CODEVALANCHE_VOICE_LEGACY_BROWSER_STORAGE_KEYS) {
    try {
      storage.removeItem(key)
      storage.removeItem(`creator.${key.slice("codevalanche.".length)}`)
    } catch {
      // Blocked storage keeps its copy; the settings file already won.
    }
  }
}
