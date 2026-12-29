import { MixError } from "../../../../../lib/desktop/video/error.ts"
import { requestCodevalancheRoute } from "../../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheDesktopVoiceTranscribeRequests } from "../../../../../lib/generated/contracts/workspace-routes/index.ts"
import {
  CODEVALANCHE_VOICE_FRAME_SAMPLES as block, CODEVALANCHE_VOICE_TARGET_SAMPLE_RATE as rate,
  encodeCodevalancheVoicePcm16, encodeCodevalancheVoiceWav, measureCodevalancheVoicePeak, measureCodevalancheVoiceRms,
} from "../../../../../lib/desktop/voice/index.ts"
import {
  CODEVALANCHE_VOICE_UPLOAD_MAX_CLIP_MS, CODEVALANCHE_VOICE_UPLOAD_MIN_CLIP_MS,
  encodeCodevalancheVoiceBase64, splitCodevalancheVoiceWavForUpload, type CodevalancheVoiceUploadPiece,
} from "../../codevalancheVoiceTranscribeUpload.ts"
import type { SpokenWord } from "../../../../../lib/desktop/video/captions.ts"
import { cancellable, decodeAudio, NoAudioTrack } from "./decodeAudio.ts"
import { isRecordingOrigin } from "./recordingOrigin.ts"

type WhisperPhrase = SpokenWord & { words?: SpokenWord[]; detectedLanguage?: string }

const unavailable = "whisper_unavailable"
const failed = "whisper_failed"
const ms = (samples: number) => Math.round(samples * 1000 / rate)

// An answer that is not JSON is judged by its status alone.
async function bodyOf(response: Response) {
  try { return await response.json() } catch { return null }
}

async function localWhisper(signal: AbortSignal, piece?: CodevalancheVoiceUploadPiece, rawWav = false) {
  signal.throwIfAborted()
  // The standalone demo and ordinary browser tabs must not send voice requests.
  if (!(window as Window & {codevalancheDesktop?: {windowControls?: unknown}}).codevalancheDesktop?.windowControls || !isRecordingOrigin(window.location)) {
    throw new MixError(unavailable)
  }
  const { method, path } = codevalancheDesktopVoiceTranscribeRequests.POST()
  // Negotiate once, before sending audio. Never replay a failed or aborted upload.
  const raw = piece && rawWav ? piece.wav : null
  // Abort the native request and release this job even if the transport is
  // still settling. Never stop the shared dictation engine from the editor.
  const response = await cancellable(requestCodevalancheRoute(raw ? path + "?route=local&fallback=0&timestamps=1" : path, {
    method, cache: "no-store", mode: "same-origin", redirect: "error", signal, priority: "low",
    headers: { "content-type": raw ? "audio/wav" : "application/json" },
    body: raw
      ? raw.buffer instanceof ArrayBuffer && raw.byteOffset === 0 && raw.byteLength === raw.buffer.byteLength
        ? raw.buffer : raw.slice().buffer
      : JSON.stringify({
          route: "local", modelId: "", fallback: false, timestamps: true,
          ...(piece ? {
            action: "transcribe", purpose: "final", decode: "full", detectLanguage: "1",
            contentBase64: encodeCodevalancheVoiceBase64(piece.wav), durationMs: piece.durationMs,
          } : { action: "probe" }),
        }),
  }), signal)
  signal.throwIfAborted()
  const value = await cancellable(bodyOf(response), signal)
  signal.throwIfAborted()
  if (!piece) {
    if (!response.ok || value?.ok !== true || value.available !== true ||
      value.engine !== "local" || value.destination !== "local") throw new MixError(unavailable)
  } else if (response.status === 503 || value?.reason === "no-engine" || value?.reason === "local-only") {
    throw new MixError(unavailable)
  } else if (value?.reason === "empty") {
    return { text: "" }
  } else if (!response.ok || value?.ok !== true || typeof value.text !== "string") {
    throw new MixError(failed)
  }
  return value
}

function toMono(audio: AudioBuffer, signal: AbortSignal) {
  if (audio.sampleRate !== rate || !audio.length || !audio.numberOfChannels) throw new MixError(failed)
  if (audio.numberOfChannels === 1) return audio.getChannelData(0)
  const mono = new Float32Array(audio.length)
  for (let channel = 0; channel < audio.numberOfChannels; channel++) {
    signal.throwIfAborted()
    const samples = audio.getChannelData(channel)
    for (let i = 0; i < mono.length; i++) mono[i] += samples[i] / audio.numberOfChannels
  }
  return mono
}

function toWav(mono: Float32Array) {
  const frames = []
  for (let i = 0; i < mono.length; i += block) {
    const frame = mono.subarray(i, i + block)
    frames.push({ samples: encodeCodevalancheVoicePcm16(frame), peak: measureCodevalancheVoicePeak(frame),
      rms: measureCodevalancheVoiceRms(frame) })
  }
  return encodeCodevalancheVoiceWav(frames)
}

// Measure in source samples so the trimmed WAV and its timestamp offset have the same origin.
function activity(mono: Float32Array, start: number, end: number) {
  let first = end, last = start
  for (let at = start; at < end; at += block) {
    const next = Math.min(end, at + block)
    if (measureCodevalancheVoiceRms(mono.subarray(at, next)) < 0.002) continue
    first = Math.min(first, at)
    last = next
  }
  if (last <= first) return null
  return { first, last }
}

function clean(text: string) {
  return text.replace(/[\s\p{Cc}\u202a-\u202e\u2066-\u2069]+/gu, " ").trim()
}

function timings(raw: unknown, offset: number, limit: number): SpokenWord[] {
  if (!Array.isArray(raw)) return []
  const result: SpokenWord[] = []
  for (const item of raw) {
    if (!Number.isFinite(item?.startMs) || !Number.isFinite(item?.endMs) || typeof item.text !== "string") continue
    const startMs = Math.max(offset, offset + Math.round(item.startMs))
    const endMs = Math.min(limit, offset + Math.round(item.endMs))
    const text = clean(item.text)
    if (!text || endMs <= startMs) continue
    if (startMs < (result.at(-1)?.endMs ?? offset)) continue
    result.push({ startMs, endMs, text })
  }
  return result
}

// The UI locale is not a declaration of the language spoken in the recording.
// Leaving languageTag unset selects Whisper's language=auto for every clip.
export async function transcribeRecording(file: File, signal: AbortSignal, _locale: string): Promise<WhisperPhrase[]> {
  let ready = false
  try {
    // A stopped model starts on the first audible upload. A separate warm
    // request here would also start it for silent or undecodable recordings.
    const probe = await localWhisper(signal)
    ready = true
    const mono = toMono(await decodeAudio(file, signal, rate), signal)
    signal.throwIfAborted()
    const phrases: WhisperPhrase[] = []
    // One window plus the uploader's minimum tail gives the same quiet cut
    // without encoding and retaining a second copy of the complete recording.
    const windowSamples = Math.ceil(rate * (CODEVALANCHE_VOICE_UPLOAD_MAX_CLIP_MS + CODEVALANCHE_VOICE_UPLOAD_MIN_CLIP_MS) / 1000)
    let frame = 0
    while (frame < mono.length) {
      signal.throwIfAborted()
      const samples = mono.subarray(frame, frame + windowSamples)
      const piece = splitCodevalancheVoiceWavForUpload(toWav(samples), ms(samples.length))[0]
      if (!piece || piece.wav.byteLength <= 44) throw new MixError(failed)
      // The final WAV can include zero padding. Use actual PCM frames to avoid accumulating rounded offsets.
      const pieceStart = frame
      frame = Math.min(mono.length, frame + (piece.wav.byteLength - 44) / 2)
      const active = activity(mono, pieceStart, frame)
      if (!active) continue
      // Whisper can assign the first word to all leading silence. Keep 100 ms of
      // context before the first active block. Only the local request is shorter.
      const start = Math.max(pieceStart, active.first - Math.round(rate * 0.1))
      // Trimming cannot make a second piece. Reuse the uploader's 300 ms padding.
      const upload = start === pieceStart ? piece :
        splitCodevalancheVoiceWavForUpload(toWav(mono.subarray(start, frame)), ms(frame - start))[0]
      if (!upload) throw new MixError(failed)
      const result = await localWhisper(signal, upload, probe.rawWav === true)
      const detectedLanguage = typeof result.detectedLanguage === "string" && /^[a-z]{2,3}$/i.test(result.detectedLanguage)
        ? result.detectedLanguage.toLowerCase() : undefined
      const text = clean(result.text)
      if (!text) continue
      const segments = timings(result.segments, ms(start), ms(frame))
      const words = timings(result.words, ms(start), ms(frame))
      if (!segments.length) {
        let startMs = ms(active.first), endMs = ms(active.last)
        if (words.length) {
          startMs = Math.min(startMs, words[0].startMs)
          endMs = Math.max(endMs, words[words.length - 1].endMs)
        }
        segments.push({ startMs, endMs, text })
      }
      for (const segment of segments) {
        const tokens = words.filter(w => w.startMs >= segment.startMs && w.endMs <= segment.endMs)
        phrases.push({ ...segment, ...(tokens.length ? { words: tokens } : {}), ...(detectedLanguage ? { detectedLanguage } : {}) })
      }
    }
    return phrases
  } catch (error) {
    if (signal.aborted) throw new DOMException("Aborted", "AbortError")
    if (error instanceof NoAudioTrack) return []
    if (!ready || (error instanceof Error && error.message === unavailable)) throw new MixError(unavailable)
    throw new MixError(failed)
  }
}
