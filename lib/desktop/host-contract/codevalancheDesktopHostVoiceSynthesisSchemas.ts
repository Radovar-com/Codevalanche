import type { VoiceSpeakRequest as CodevalancheDesktopHostVoiceSynthesisSpeakRequest } from "../../generated/contracts/desktop-host/index.ts"
import { hostVoiceRules, type VoiceReplies } from "../../generated/contracts/native-voice.ts"

/**
 * Raw voice synthesis contract characterized from `voice_synthesis.rs` under
 * `desktop/src-tauri/src/commands`. The host only returns audio bytes; playback
 * belongs to the renderer. These shapes precede the client normalizers that
 * turn base64 into a Uint8Array and normalize the installed voice list.
 */

export type CodevalancheDesktopHostVoiceSynthesisListRequest = undefined

export type { CodevalancheDesktopHostVoiceSynthesisSpeakRequest }

export type CodevalancheDesktopHostVoiceSynthesisListResult = VoiceReplies["voice_synthesis_list_voices"]
export type CodevalancheDesktopHostVoiceSynthesisSpeakResult = VoiceReplies["voice_synthesis_speak"]

export const CODEVALANCHE_DESKTOP_HOST_VOICE_SYNTHESIS_SCHEMA_IDS = Object.freeze({
  "voiceSynthesis.listVoices": Object.freeze([
    "CodevalancheDesktopHostVoiceSynthesisListRequest",
    "CodevalancheDesktopHostVoiceSynthesisListResult",
  ]),
  "voiceSynthesis.speak": Object.freeze([
    "CodevalancheDesktopHostVoiceSynthesisSpeakRequest",
    "CodevalancheDesktopHostVoiceSynthesisSpeakResult",
  ]),
})

function readRecord<const Required extends string, const Optional extends string = never>(
  value: unknown, required: readonly Required[], optional: readonly Optional[] = [],
): (Record<Required, unknown> & Partial<Record<Optional, unknown>>) | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  try {
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return null
    const keys = Reflect.ownKeys(value)
    const known: readonly string[] = [...required, ...optional]
    if (keys.some(key => typeof key !== "string" || !known.includes(key))) return null
    if (required.some(key => !keys.includes(key))) return null
    const descriptors = Object.getOwnPropertyDescriptors(value)
    const record: Record<string, unknown> = {}
    for (const key of keys) {
      const descriptor = descriptors[key as string]
      if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) return null
      record[key as string] = descriptor.value
    }
    return record as Record<Required, unknown> & Partial<Record<Optional, unknown>>
  } catch {
    return null
  }
}

function isWireString(value: unknown): value is string {
  // JSON decoded into Rust strings cannot contain an unpaired surrogate.
  return typeof value === "string" && !/\p{Surrogate}/u.test(value)
}

function trimRustWhitespace(value: string): string {
  // Rust str::trim uses Unicode White_Space, unlike JS trim (notably U+0085
  // and U+FEFF). Lengths below count Unicode scalar values, not UTF-16 units.
  return value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "")
}

export function isCodevalancheDesktopHostVoiceSynthesisListRequest(value: unknown): value is CodevalancheDesktopHostVoiceSynthesisListRequest {
  return value === undefined
}

export function isCodevalancheDesktopHostVoiceSynthesisSpeakRequest(value: unknown): value is CodevalancheDesktopHostVoiceSynthesisSpeakRequest {
  const request = readRecord(value, ["text"], ["voiceId", "rate"])
  if (!request || !isWireString(request.text)) return false
  const text = trimRustWhitespace(request.text)
  if (!text || [...text].length > 2_000) return false
  if (Object.hasOwn(request, "voiceId") && request.voiceId !== null) {
    if (!isWireString(request.voiceId) || !trimRustWhitespace(request.voiceId) || [...request.voiceId].length > 512) return false
  }
  if (Object.hasOwn(request, "rate") && request.rate !== null) {
    if (typeof request.rate !== "number" || !Number.isFinite(request.rate) || request.rate < 0.5 || request.rate > 2) return false
  }
  return true
}

function isFailure(value: unknown, command: "list" | "speak"): boolean {
  const failure = readRecord(value, ["ok", "error"], ["detail"])
  if (failure?.ok !== false) return false
  const rules = hostVoiceRules[command]
  if (rules.detailed.some(code => code === failure.error)) return isWireString(failure.detail)
  return !Object.hasOwn(failure, "detail") && rules.simple.some(code => code === failure.error)
}

export function isCodevalancheDesktopHostVoiceSynthesisListResult(value: unknown): value is CodevalancheDesktopHostVoiceSynthesisListResult {
  if (isFailure(value, "list")) return true
  const result = readRecord(value, hostVoiceRules.list.fields)
  if (result?.ok !== true || !isWireString(result.defaultVoiceId) || !Array.isArray(result.voices)) return false
  return result.voices.every(value => {
    const voice = readRecord(value, hostVoiceRules.voice)
    return voice !== null && isWireString(voice.id) && isWireString(voice.displayName) && isWireString(voice.language)
      && hostVoiceRules.genders.some(gender => gender === voice.gender)
  })
}

export function isCodevalancheDesktopHostVoiceSynthesisSpeakResult(value: unknown): value is CodevalancheDesktopHostVoiceSynthesisSpeakResult {
  if (isFailure(value, "speak")) return true
  const result = readRecord(value, hostVoiceRules.speak.fields)
  if (result?.ok !== true || !isWireString(result.voiceId) || typeof result.wavBase64 !== "string") return false
  if (typeof result.bytes !== "number" || !Number.isInteger(result.bytes) || result.bytes < 0) return false
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(result.wavBase64)) return false
  const padding = result.wavBase64.endsWith("==") ? 2 : result.wavBase64.endsWith("=") ? 1 : 0
  return result.bytes === result.wavBase64.length / 4 * 3 - padding
}
