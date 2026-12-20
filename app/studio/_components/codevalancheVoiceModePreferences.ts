"use client"

/**
 * What the user chose about voice mode, in the shape the loop reads.
 *
 * WHERE IT IS KEPT CHANGED ON 2026-09-23 (audit V-5 / V-10). These choices
 * used to live in this window's localStorage and could only be reached from a
 * menu on the voice-mode strip, i.e. after starting voice mode. They now live
 * in Settings > Voice, in the account's settings file
 * (`lib/desktop/voice/codevalancheDesktopVoiceSettings.ts`), and
 * `projectCodevalancheVoiceModePreferences` turns that block into this shape.
 * Nothing writes the old storage key any more; the one-time move of a legacy
 * window's choices reads it in `lib/desktop/voice/codevalancheDesktopVoiceSettings.ts`.
 * The storage reader and writer below are kept for the parse rules they pin
 * (`tests/codevalanche-voice-mode-preferences.test.mts`).
 *
 * PARSING IS TOTAL. Everything read back is validated against the same bounds
 * the loop enforces, because stored values are user-writable, survive
 * downgrades, and a rate of 40 or a pause of 0 would leave the conversation
 * unusable with no visible cause.
 */

import { normalizeCodevalancheDesktopVoiceInputDeviceId, type CodevalancheDesktopVoiceSettings } from "../../../lib/desktop/voice/codevalancheDesktopVoiceSettings.ts"

import {
  CODEVALANCHE_VOICE_CONVERSATION_DEFAULT_OPTIONS,
  CODEVALANCHE_VOICE_TURN_END_SILENCE_MAX_MS,
  CODEVALANCHE_VOICE_TURN_END_SILENCE_MIN_MS,
  clampCodevalancheVoiceTurnEndSilenceMs,
} from "../../../lib/codevalanche/voice/codevalancheVoiceConversationOptions.ts"
import {
  CODEVALANCHE_VOICE_SPEECH_RATE_DEFAULT,
  CODEVALANCHE_VOICE_SPEECH_RATE_MAX,
  CODEVALANCHE_VOICE_SPEECH_RATE_MIN,
} from "../../../lib/codevalanche/voice/codevalancheVoiceSpeechSynthesis.ts"

export const CODEVALANCHE_VOICE_MODE_STORAGE_KEY = "codevalanche.voice.mode.preferences"

export type CodevalancheVoiceModePreferences = {
  /** Chosen voice, or null to let the spoken language decide. */
  readonly voiceURI: string | null
  readonly rate: number
  /** Silence that ends a turn, in milliseconds. */
  readonly turnEndSilenceMs: number
  /** Speak replies at all. Muting keeps the listening half working. */
  readonly muted: boolean
  /** Talking over the assistant stops it. */
  readonly bargeIn: boolean
  /**
   * The microphone chosen in the composer's microphone menu (a browser device
   * id). Voice mode listens on it, as dictation does; absent: the default.
   */
  readonly inputDeviceId?: string | null
}

export const CODEVALANCHE_VOICE_MODE_DEFAULT_PREFERENCES: CodevalancheVoiceModePreferences = {
  voiceURI: null,
  rate: CODEVALANCHE_VOICE_SPEECH_RATE_DEFAULT,
  turnEndSilenceMs: CODEVALANCHE_VOICE_CONVERSATION_DEFAULT_OPTIONS.turnEndSilenceMs,
  muted: false,
  bargeIn: true,
}

export const CODEVALANCHE_VOICE_MODE_RATE_MIN = CODEVALANCHE_VOICE_SPEECH_RATE_MIN
export const CODEVALANCHE_VOICE_MODE_RATE_MAX = CODEVALANCHE_VOICE_SPEECH_RATE_MAX
export const CODEVALANCHE_VOICE_MODE_PAUSE_MIN_MS = CODEVALANCHE_VOICE_TURN_END_SILENCE_MIN_MS
export const CODEVALANCHE_VOICE_MODE_PAUSE_MAX_MS = CODEVALANCHE_VOICE_TURN_END_SILENCE_MAX_MS

function clampRate(value: unknown): number {
  const rate = typeof value === "number" ? value : Number.NaN
  if (!Number.isFinite(rate)) return CODEVALANCHE_VOICE_SPEECH_RATE_DEFAULT
  return Math.min(
    CODEVALANCHE_VOICE_SPEECH_RATE_MAX,
    Math.max(CODEVALANCHE_VOICE_SPEECH_RATE_MIN, Math.round(rate * 20) / 20),
  )
}

/** Total over any input: a corrupt blob yields the defaults, never a throw. */
export function parseCodevalancheVoiceModePreferences(
  payload: unknown,
): CodevalancheVoiceModePreferences {
  if (!payload || typeof payload !== "object") return CODEVALANCHE_VOICE_MODE_DEFAULT_PREFERENCES
  const record = payload as Record<string, unknown>
  return {
    voiceURI:
      typeof record.voiceURI === "string" && record.voiceURI.trim().length > 0
        ? record.voiceURI
        : null,
    rate: clampRate(record.rate),
    turnEndSilenceMs: clampCodevalancheVoiceTurnEndSilenceMs(
      typeof record.turnEndSilenceMs === "number"
        ? record.turnEndSilenceMs
        : CODEVALANCHE_VOICE_CONVERSATION_DEFAULT_OPTIONS.turnEndSilenceMs,
    ),
    muted: record.muted === true,
    // Absent means on: barge-in is the behaviour that makes the mode usable,
    // and a preferences blob written before it existed must not disable it.
    bargeIn: record.bargeIn !== false,
    inputDeviceId: normalizeCodevalancheDesktopVoiceInputDeviceId(record.inputDeviceId) ?? null,
  }
}

/**
 * Settings > Voice, read as the loop's preferences. "Read replies aloud" is the
 * inverse of `muted`, which is how the menu item this replaces got its state
 * backwards on screen (audit V-4): the setting now says what it does.
 */
export function projectCodevalancheVoiceModePreferences(
  voice: Pick<CodevalancheDesktopVoiceSettings, "voiceURI" | "speakingRate" | "turnEndSilenceMs" | "readRepliesAloud" | "stopWhenInterrupted" | "inputDeviceId">,
): CodevalancheVoiceModePreferences {
  return parseCodevalancheVoiceModePreferences({
    voiceURI: voice.voiceURI,
    rate: voice.speakingRate,
    turnEndSilenceMs: voice.turnEndSilenceMs,
    muted: !voice.readRepliesAloud,
    bargeIn: voice.stopWhenInterrupted,
    inputDeviceId: voice.inputDeviceId,
  })
}

type StorageScope = { localStorage?: Storage | null }

export function readCodevalancheVoiceModePreferences(
  scope: unknown,
): CodevalancheVoiceModePreferences {
  const storage = (scope as StorageScope | null)?.localStorage
  if (!storage) return CODEVALANCHE_VOICE_MODE_DEFAULT_PREFERENCES
  try {
    const raw = storage.getItem(CODEVALANCHE_VOICE_MODE_STORAGE_KEY)
    if (!raw) return CODEVALANCHE_VOICE_MODE_DEFAULT_PREFERENCES
    return parseCodevalancheVoiceModePreferences(JSON.parse(raw))
  } catch {
    // A profile with storage denied or a half-written blob is not a reason to
    // refuse voice mode; it is a reason to use the defaults.
    return CODEVALANCHE_VOICE_MODE_DEFAULT_PREFERENCES
  }
}

export function writeCodevalancheVoiceModePreferences(
  scope: unknown,
  preferences: CodevalancheVoiceModePreferences,
): void {
  const storage = (scope as StorageScope | null)?.localStorage
  if (!storage) return
  try {
    storage.setItem(CODEVALANCHE_VOICE_MODE_STORAGE_KEY, JSON.stringify(preferences))
  } catch {
    // Losing the preference is survivable; losing the session is not.
  }
}
