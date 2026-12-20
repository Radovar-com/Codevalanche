/**
 * What a LIVE dictation clip asks of the transcription route, and the decoder
 * knobs that answer it (owner, 11 Oct 2026: the composer fills with the words
 * while the user is still speaking, "like Claude").
 *
 * A batch clip — the phone companion, hands-free voice mode, every caller that
 * existed before — sends none of these fields and is decoded exactly as it
 * always was. Only the loopback engine ever receives the knobs; the
 * transcriber enforces that (`codevalancheVoiceOpenAiCompatibleTranscriber.ts`).
 *
 * THE NUMBERS ARE MEASURED, on the reference system with the pinned whisper-server
 * v1.9.2 (CPU, large-v3-turbo-q5, 14 threads), 11 Oct 2026:
 *
 *   - Full encoder context costs ~4.5 s per request whatever the clip length.
 *     A clip-sized `audio_ctx` (its own 20 ms positions plus a margin) costs
 *     0.7 s at 3.7 s of audio, 1.3 s at 7.8 s and 2.1 s at 13 s.
 *   - A clip-sized context is NOT reliable on large-v3-turbo (12 Oct, three
 *     TTS sentences cut at 3.5/5/7 s and whole, 2.1–10.3 s): with the clip's
 *     length +48/+64/+128 most decodes were garbage ("and", "to the to the",
 *     "a, a, a"). With at least 500 positions (10 s) every cut decoded right,
 *     at ~1.4 s — but even then a whole sentence was sometimes said twice or
 *     lost its first words. Hence: the shortened encoder only ever draws the
 *     muted preview, never at fewer than 500 positions, and behind the guard
 *     in `codevalancheVoiceLiveDictation.ts`; a settled phrase always gets the
 *     full encoder (`fullQuality`).
 *   - `temperature_inc=0` on previews: the fallback's silent re-decodes are
 *     what make a slow request three times slower. A settled phrase keeps the
 *     fallback on, as the batch recorder always had it.
 *   - `language=auto` pays a whole extra window encode on every request; the
 *     client detects once and sends the language afterwards.
 *   - On the GPU (self-built v1.9.2 with Vulkan, RX 7800 XT, 12 Oct) the full
 *     encoder costs ~0.18 s and a 1–2 s window ~0.15 s, while a clip-sized
 *     encoder still looped at 3.5 s ("and so my fellow Americans" three
 *     times). So the client stops asking for it once the engine's measured
 *     full decode is under a second (`codevalancheVoiceLivePace.ts`).
 */

import type { CodevalancheVoiceDecodingOptions } from "./codevalancheVoiceTranscriptionContract.ts"

export type CodevalancheVoiceLiveDictationPurpose = "interim" | "final"

/** Speech before the first preview: below it a preview says too little to help. */
export const CODEVALANCHE_VOICE_LIVE_REDUCED_CONTEXT_MIN_MS = 3_500

/** Extra encoder positions past the clip's own. */
export const CODEVALANCHE_VOICE_LIVE_AUDIO_CTX_MARGIN = 64

/** The fewest encoder positions a shortened decode gets (10 s); fewer produced garbage. */
export const CODEVALANCHE_VOICE_LIVE_AUDIO_CTX_FLOOR = 500

/** whisper's full encoder window, in 20 ms positions (30 s). */
export const CODEVALANCHE_VOICE_FULL_AUDIO_CTX = 1_500

/** The previous words handed to the decoder as context; whisper reads ~224 tokens. */
export const CODEVALANCHE_VOICE_LIVE_CONTEXT_PROMPT_MAX_CHARS = 400

export type CodevalancheVoiceLiveTranscribeRequest = {
  readonly purpose: CodevalancheVoiceLiveDictationPurpose | null
  /** The client asks for a clip-sized encoder; honoured only past the floor. */
  readonly reducedContext: boolean
  /** The one request that must report which language it heard. */
  readonly detectLanguage: boolean
  /** A settled phrase: the full encoder, with whisper's own fallback on. */
  readonly fullQuality: boolean
  readonly contextPrompt: string | null
}

/**
 * Reads the live fields from any field reader (multipart or JSON). Anything
 * unrecognised is absent, so a malformed field degrades to a batch decode.
 */
export function readCodevalancheVoiceLiveTranscribeRequest(
  read: (name: string) => string | null,
): CodevalancheVoiceLiveTranscribeRequest {
  const field = (name: string) => (read(name) ?? "").trim()
  const purpose = field("purpose")
  return {
    purpose: purpose === "interim" || purpose === "final" ? purpose : null,
    reducedContext: field("reducedContext") === "1",
    detectLanguage: field("detectLanguage") === "1",
    fullQuality: field("decode") === "full",
    contextPrompt: sanitizeCodevalancheVoiceContextPrompt(read("contextPrompt")),
  }
}

/**
 * The words already dictated, as decoder context: control characters removed,
 * whitespace collapsed, and only the TAIL kept — the end of what was said is
 * what the next phrase continues.
 */
export function sanitizeCodevalancheVoiceContextPrompt(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  // eslint-disable-next-line no-control-regex
  const flat = raw.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim()
  if (!flat) return null
  return flat.length > CODEVALANCHE_VOICE_LIVE_CONTEXT_PROMPT_MAX_CHARS
    ? flat.slice(flat.length - CODEVALANCHE_VOICE_LIVE_CONTEXT_PROMPT_MAX_CHARS).trimStart()
    : flat
}

/** The clip-sized encoder context, or `null` when the full window must be used. */
export function resolveCodevalancheVoiceLiveAudioCtx(durationMs: number): number | null {
  if (!Number.isFinite(durationMs) || durationMs < CODEVALANCHE_VOICE_LIVE_REDUCED_CONTEXT_MIN_MS) return null
  const positions = Math.max(
    Math.ceil(durationMs / 20) + CODEVALANCHE_VOICE_LIVE_AUDIO_CTX_MARGIN,
    CODEVALANCHE_VOICE_LIVE_AUDIO_CTX_FLOOR,
  )
  return positions >= CODEVALANCHE_VOICE_FULL_AUDIO_CTX ? null : positions
}

/**
 * The decoder knobs for one live clip. `undefined` for a batch clip, so the
 * request the transcriber builds is byte-for-byte the one it built before.
 */
export function buildCodevalancheVoiceLiveDecoding(
  request: CodevalancheVoiceLiveTranscribeRequest,
  durationMs: number,
): CodevalancheVoiceDecodingOptions | undefined {
  if (request.purpose === null) return undefined
  return {
    audioCtx: request.reducedContext && !request.fullQuality ? resolveCodevalancheVoiceLiveAudioCtx(durationMs) : null,
    temperatureIncrement: request.fullQuality ? null : 0,
    responseFormat: request.detectLanguage ? "verbose_json" : "json",
  }
}

/** Vocabulary first, then the user's own last words, which whisper reads as "what came before". */
export function composeCodevalancheVoiceDecoderPrompt(vocabularyHint: string | null, contextPrompt: string | null): string | null {
  // Closed by a full stop, as the native route sends it: whisper copies the prompt's punctuation.
  if (!contextPrompt) return vocabularyHint ? `${vocabularyHint}.` : vocabularyHint
  return vocabularyHint ? `${vocabularyHint}. ${contextPrompt}` : contextPrompt
}
