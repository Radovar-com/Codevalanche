/**
 * How fast the engine on this computer answers, and the live-dictation lengths
 * that follow from it (owner, 12 Oct 2026: "local dictation must be fast";
 * the engine runs on the GPU when the machine has a usable one).
 *
 * THE LENGTHS ARE A FUNCTION OF ONE NUMBER: how long a full-encoder decode
 * takes, end to end, as the session measures it. Bench on the reference system,
 * large-v3-turbo-q5, self-built whisper.cpp v1.9.2 (12 Oct 2026):
 *
 *   - CPU, 14 threads: ~4.5 s per decode, whatever the clip's length;
 *   - Radeon RX 7800 XT through Vulkan: ~0.18 s, and 0.14–0.16 s for a 1–2 s
 *     window ("And so...", "And so, my fellow", "And so, my fellow Americans").
 *
 * The CPU numbers ARE the old constants, so a CPU machine — and any session
 * before its first answer — dictates exactly as before. The rules:
 *
 *   - A pause settles a phrase at once when the phrase is at least as long as
 *     settling it takes (never under a second, never over 3.5 s): a shorter
 *     one would keep the engine busier than the speaker, so it waits to merge.
 *   - Previews start once the speech is twice as long as a decode (never under
 *     a second: below it a preview says one word): a preview that costs more
 *     than half the speech it shows lags the speaker.
 *   - The clip-sized encoder (`audio_ctx`) only where a full decode takes a
 *     second or more. It exists to make the CPU's previews affordable, and it
 *     is the encoder that drops a phrase's first words; a GPU never needs it.
 *
 * WHAT COUNTS AS A MEASUREMENT: every answer decoded with the full encoder (a
 * settled phrase, or a preview sent without the clip-sized encoder). A
 * clip-sized preview is three times cheaper and says nothing about the full
 * one. Only the engine on this computer is timed; a hosted route bills per
 * request, so its lengths stay fixed whatever it answers in.
 *
 * ONE PACE PER PAGE. The composer starts a new session for every recording;
 * the pace outlives them, so the second dictation previews from its first
 * second instead of re-learning the engine.
 */

import { CODEVALANCHE_VOICE_LIVE_REDUCED_CONTEXT_MIN_MS } from "./codevalancheVoiceLiveTranscribeRequest.ts"

/** The lengths before anything was measured, and their ceiling: the CPU's. */
export const CODEVALANCHE_LIVE_DICTATION_CPU_LENGTH_MS = CODEVALANCHE_VOICE_LIVE_REDUCED_CONTEXT_MIN_MS
/** No phrase is settled, and no preview asked for, under a second of speech. */
export const CODEVALANCHE_LIVE_DICTATION_LENGTH_FLOOR_MS = 1_000
/** A full decode faster than this needs no clip-sized encoder. */
export const CODEVALANCHE_LIVE_DICTATION_REDUCED_CONTEXT_WORTH_MS = 1_000

const PREVIEW_SPEECH_PER_DECODE = 2
const SMOOTHING_KEPT = 0.6

export type CodevalancheLiveDictationPace = {
  /** Smoothed end-to-end time of a full-encoder decode; `null` until one answered. */
  fullDecodeMs: number | null
}

export type CodevalancheLiveDictationLengths = {
  /** A pause settles the phrase at once from this much speech. */
  readonly phraseMinMs: number
  /** The first preview of a window waits for this much speech. */
  readonly interimStartMs: number
  /** Previews may ask for the clip-sized encoder. */
  readonly reducedContext: boolean
}

export function createCodevalancheLiveDictationPace(): CodevalancheLiveDictationPace {
  return { fullDecodeMs: null }
}

/** The page's pace, shared by every dictation session that is not handed its own. */
export const codevalancheLiveDictationPagePace: CodevalancheLiveDictationPace = createCodevalancheLiveDictationPace()

export function recordCodevalancheLiveDictationDecode(pace: CodevalancheLiveDictationPace, elapsedMs: number): void {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return
  pace.fullDecodeMs = pace.fullDecodeMs === null
    ? elapsedMs
    : pace.fullDecodeMs * SMOOTHING_KEPT + elapsedMs * (1 - SMOOTHING_KEPT)
}

function clampLength(ms: number): number {
  return Math.round(Math.min(CODEVALANCHE_LIVE_DICTATION_CPU_LENGTH_MS, Math.max(CODEVALANCHE_LIVE_DICTATION_LENGTH_FLOOR_MS, ms)))
}

export function resolveCodevalancheLiveDictationLengths(fullDecodeMs: number | null): CodevalancheLiveDictationLengths {
  if (fullDecodeMs === null || !Number.isFinite(fullDecodeMs)) {
    return {
      phraseMinMs: CODEVALANCHE_LIVE_DICTATION_CPU_LENGTH_MS,
      interimStartMs: CODEVALANCHE_LIVE_DICTATION_CPU_LENGTH_MS,
      reducedContext: true,
    }
  }
  return {
    phraseMinMs: clampLength(fullDecodeMs),
    interimStartMs: clampLength(PREVIEW_SPEECH_PER_DECODE * fullDecodeMs),
    reducedContext: fullDecodeMs >= CODEVALANCHE_LIVE_DICTATION_REDUCED_CONTEXT_WORTH_MS,
  }
}
