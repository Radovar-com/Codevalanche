/**
 * The one shape `POST /api/codevalanche-desktop/voice/transcribe` reads.
 *
 * Since L9b the route is answered only by the native handler
 * (`desktop/native/rust/codevalanche-conversations/src/voice/transcription.rs`).
 * It accepts `application/json` carrying the WAV as `contentBase64`, a
 * `durationMs` within 300..30 000 and a string `modelId`, in a body inside the
 * route's 1 MiB (`routes.rs` OTHER_JSON_BYTES). A multipart form is relayed to
 * the Node route L9b deleted, so it is never answered.
 *
 * A dictation may last five minutes, so it is sent as consecutive pieces of at
 * most 24 s — 768 044 WAV bytes, 1 024 060 base64 characters, room left for
 * the other fields — each cut at the quietest 20 ms of its last 4 s so a word
 * is not split. A piece shorter than the route's floor is padded with silence.
 */

/** The route's floor (`transcription.rs`: 300.0..=30_000.0). */
export const CODEVALANCHE_VOICE_UPLOAD_MIN_CLIP_MS = 300
/** The longest piece one request carries inside the route's 1 MiB body. */
export const CODEVALANCHE_VOICE_UPLOAD_MAX_CLIP_MS = 24_000
const CUT_SEARCH_MS = 4_000
const CUT_BLOCK_MS = 20
const WAV_HEADER_BYTES = 44

export type CodevalancheVoiceUploadPiece = { readonly wav: Uint8Array; readonly durationMs: number }

type Pcm16Wav = { readonly channels: number; readonly sampleRate: number; readonly data: Uint8Array }

function ascii(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(bytes[offset] ?? 0, bytes[offset + 1] ?? 0, bytes[offset + 2] ?? 0, bytes[offset + 3] ?? 0)
}

/** 16-bit PCM WAV, read from its own chunks; `null` for anything else. */
function readPcm16Wav(wav: Uint8Array): Pcm16Wav | null {
  if (wav.byteLength < WAV_HEADER_BYTES || ascii(wav, 0) !== "RIFF" || ascii(wav, 8) !== "WAVE") return null
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength)
  let format: { channels: number; sampleRate: number } | null = null
  for (let offset = 12; offset + 8 <= wav.byteLength; ) {
    const id = ascii(wav, offset)
    const size = view.getUint32(offset + 4, true)
    const body = offset + 8
    if (id === "fmt " && size >= 16 && body + 16 <= wav.byteLength) {
      if (view.getUint16(body, true) !== 1 || view.getUint16(body + 14, true) !== 16) return null
      format = { channels: view.getUint16(body + 2, true), sampleRate: view.getUint32(body + 4, true) }
    } else if (id === "data") {
      if (!format || format.channels < 1 || format.sampleRate < 1) return null
      const end = Math.min(wav.byteLength, body + size)
      const blockAlign = 2 * format.channels
      return { ...format, data: wav.subarray(body, body + (end - body) - ((end - body) % blockAlign)) }
    }
    offset = body + size + (size % 2)
  }
  return null
}

function writePcm16Wav(source: Pcm16Wav, data: Uint8Array, frames: number): Uint8Array {
  const blockAlign = 2 * source.channels
  const dataBytes = frames * blockAlign
  const out = new Uint8Array(WAV_HEADER_BYTES + dataBytes)
  const view = new DataView(out.buffer)
  const text = (offset: number, value: string) => {
    for (let index = 0; index < 4; index += 1) out[offset + index] = value.charCodeAt(index)
  }
  text(0, "RIFF")
  view.setUint32(4, 36 + dataBytes, true)
  text(8, "WAVE")
  text(12, "fmt ")
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, source.channels, true)
  view.setUint32(24, source.sampleRate, true)
  view.setUint32(28, source.sampleRate * blockAlign, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, 16, true)
  text(36, "data")
  view.setUint32(40, dataBytes, true)
  out.set(data.subarray(0, dataBytes), WAV_HEADER_BYTES) // the rest stays zero: silence
  return out
}

/** The frame in [from, to] that starts the quietest 20 ms block. */
function quietestCut(source: Pcm16Wav, from: number, to: number): number {
  const view = new DataView(source.data.buffer, source.data.byteOffset, source.data.byteLength)
  const block = Math.max(1, Math.round((source.sampleRate * CUT_BLOCK_MS) / 1000))
  let best = to
  let bestEnergy = Number.POSITIVE_INFINITY
  for (let start = to - block; start >= from; start -= block) {
    let energy = 0
    for (let offset = start * 2 * source.channels; offset < (start + block) * 2 * source.channels; offset += 2) {
      energy += Math.abs(view.getInt16(offset, true))
    }
    if (energy < bestEnergy) {
      bestEnergy = energy
      best = start
    }
  }
  return best
}

/**
 * The pieces one recording is sent as. A WAV this cannot read is sent as it
 * is, so the route answers with its own reason.
 */
export function splitCodevalancheVoiceWavForUpload(wav: Uint8Array, durationMs: number): CodevalancheVoiceUploadPiece[] {
  const source = readPcm16Wav(wav)
  if (!source) return [{ wav, durationMs }]
  const blockAlign = 2 * source.channels
  const total = source.data.byteLength / blockAlign
  const framesFor = (ms: number) => Math.round((source.sampleRate * ms) / 1000)
  const minFrames = Math.ceil((source.sampleRate * CODEVALANCHE_VOICE_UPLOAD_MIN_CLIP_MS) / 1000)
  const maxFrames = framesFor(CODEVALANCHE_VOICE_UPLOAD_MAX_CLIP_MS)
  if (total >= minFrames && total <= maxFrames) return [{ wav, durationMs }]
  const piece = (start: number, end: number): CodevalancheVoiceUploadPiece => {
    const frames = Math.max(end - start, minFrames)
    return {
      wav: writePcm16Wav(source, source.data.subarray(start * blockAlign, end * blockAlign), frames),
      durationMs: Math.round((frames * 1000) / source.sampleRate),
    }
  }
  const pieces: CodevalancheVoiceUploadPiece[] = []
  let start = 0
  while (total - start > maxFrames) {
    const cut = quietestCut(source, start + maxFrames - framesFor(CUT_SEARCH_MS), Math.min(start + maxFrames, total - minFrames))
    pieces.push(piece(start, cut))
    start = cut
  }
  pieces.push(piece(start, total))
  return pieces
}

/** Standard base64, as the route's decoder reads it. */
export function encodeCodevalancheVoiceBase64(bytes: Uint8Array): string {
  const native = (bytes as Uint8Array & { toBase64?: () => string }).toBase64
  if (typeof native === "function") return native.call(bytes)
  let binary = ""
  for (let offset = 0; offset < bytes.byteLength; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  }
  return btoa(binary)
}

export type CodevalancheVoiceTranscribeFields = {
  readonly route: string
  readonly fallback: boolean
  /** With `fallback`: the one cloud provider the person accepted. */
  readonly fallbackTo?: "groq" | "openai" | undefined
  /** The route refuses a missing model; "" means none. */
  readonly modelId: string | undefined
  readonly languageTag?: string | null
  /** Live dictation's own fields; the route reads what it supports. */
  readonly extra?: Readonly<Record<string, string>>
}

/** One `action: "transcribe"` body. */
export function buildCodevalancheVoiceTranscribeBody(fields: CodevalancheVoiceTranscribeFields, piece: CodevalancheVoiceUploadPiece): string {
  return JSON.stringify({
    ...fields.extra,
    action: "transcribe",
    route: fields.route,
    fallback: fields.fallback,
    ...(fields.fallback && fields.fallbackTo ? { fallbackTo: fields.fallbackTo } : {}),
    modelId: fields.modelId ?? "",
    ...(fields.languageTag ? { languageTag: fields.languageTag } : {}),
    durationMs: piece.durationMs,
    contentBase64: encodeCodevalancheVoiceBase64(piece.wav),
  })
}

/** The words of consecutive pieces, as one transcript. */
export function joinCodevalancheVoiceUploadTexts(texts: readonly string[]): string {
  if (texts.length === 1) return texts[0]!
  return texts.map((text) => text.trim()).filter(Boolean).join(" ")
}
