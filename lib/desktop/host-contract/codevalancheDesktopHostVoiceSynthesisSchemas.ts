/**
 * Raw voice synthesis contract characterized from `voice_synthesis.rs` under
 * `desktop/src-tauri/src/commands`. The host only returns audio bytes; playback
 * belongs to the renderer. These shapes precede the client normalizers that
 * turn base64 into a Uint8Array and normalize the installed voice list.
 */

export type CodevalancheDesktopHostVoiceSynthesisListRequest = undefined

export type CodevalancheDesktopHostVoiceSynthesisSpeakRequest = {
  readonly text: string
  readonly voiceId?: string | null
  readonly rate?: number | null
}

export type CodevalancheDesktopHostVoiceSynthesisVoice = {
  readonly id: string
  readonly displayName: string
  readonly language: string
  readonly gender: "female" | "male" | "unknown"
}

export type CodevalancheDesktopHostVoiceSynthesisFailure =
  | {
      readonly ok: false
      readonly error: "unauthorized_sender" | "voice_synthesis_worker_failed" | "voice_synthesis_unsupported_platform"
    }
  | { readonly ok: false; readonly error: "voice_synthesis_unavailable"; readonly detail: string }

export type CodevalancheDesktopHostVoiceSynthesisListResult =
  | {
      readonly ok: true
      readonly voices: readonly CodevalancheDesktopHostVoiceSynthesisVoice[]
      readonly defaultVoiceId: string
    }
  | CodevalancheDesktopHostVoiceSynthesisFailure

export type CodevalancheDesktopHostVoiceSynthesisSpeakResult =
  | { readonly ok: true; readonly voiceId: string; readonly bytes: number; readonly wavBase64: string }
  | CodevalancheDesktopHostVoiceSynthesisFailure
  | { readonly ok: false; readonly error: "voice_synthesis_request_invalid" }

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

function readRecord(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  try {
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return null
    const keys = Reflect.ownKeys(value)
    if (keys.some(key => typeof key !== "string" || (!required.includes(key) && !optional.includes(key)))) return null
    if (required.some(key => !keys.includes(key))) return null
    const descriptors = Object.getOwnPropertyDescriptors(value)
    const record: Record<string, unknown> = {}
    for (const key of keys) {
      const descriptor = descriptors[key as string]
      if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) return null
      record[key as string] = descriptor.value
    }
    return record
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

function isFailure(value: unknown, allowInvalidRequest: boolean): boolean {
  const failure = readRecord(value, ["ok", "error"], ["detail"])
  if (failure?.ok !== false) return false
  if (failure.error === "voice_synthesis_unavailable") return isWireString(failure.detail)
  return !Object.hasOwn(failure, "detail") && (
    failure.error === "unauthorized_sender"
    || failure.error === "voice_synthesis_worker_failed"
    || failure.error === "voice_synthesis_unsupported_platform"
    || (allowInvalidRequest && failure.error === "voice_synthesis_request_invalid")
  )
}

export function isCodevalancheDesktopHostVoiceSynthesisListResult(value: unknown): value is CodevalancheDesktopHostVoiceSynthesisListResult {
  if (isFailure(value, false)) return true
  const result = readRecord(value, ["ok", "voices", "defaultVoiceId"])
  if (result?.ok !== true || !isWireString(result.defaultVoiceId) || !Array.isArray(result.voices)) return false
  return result.voices.every(value => {
    const voice = readRecord(value, ["id", "displayName", "language", "gender"])
    return voice !== null && isWireString(voice.id) && isWireString(voice.displayName) && isWireString(voice.language)
      && (voice.gender === "female" || voice.gender === "male" || voice.gender === "unknown")
  })
}

export function isCodevalancheDesktopHostVoiceSynthesisSpeakResult(value: unknown): value is CodevalancheDesktopHostVoiceSynthesisSpeakResult {
  if (isFailure(value, true)) return true
  const result = readRecord(value, ["ok", "voiceId", "bytes", "wavBase64"])
  if (result?.ok !== true || !isWireString(result.voiceId) || typeof result.wavBase64 !== "string") return false
  if (typeof result.bytes !== "number" || !Number.isInteger(result.bytes) || result.bytes < 0) return false
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(result.wavBase64)) return false
  const padding = result.wavBase64.endsWith("==") ? 2 : result.wavBase64.endsWith("=") ? 1 : 0
  return result.bytes === result.wavBase64.length / 4 * 3 - padding
}
