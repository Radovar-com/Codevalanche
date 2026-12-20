/**
 * The audio layer every voice feature stands on: PCM frames, not a blob.
 *
 * THE DEFECT THIS PREVENTS. The obvious way to record speech is `MediaRecorder`
 * -> one `Blob` at stop. It is also a dead end, in two directions at once.
 *
 *   1. WHAT THE TRANSCRIBER WANTS. Whisper — every build of it, local or
 *      hosted — decodes 16 kHz mono PCM. A `MediaRecorder` blob is webm/opus at
 *      whatever rate the browser picked, so something has to decode and resample
 *      it anyway. Doing that on the server means shipping ffmpeg; doing it here
 *      means the bytes were captured in the wrong shape to begin with.
 *   2. WHAT A CONVERSATION WANTS. A blob is only readable once the speaker has
 *      stopped talking. Every live behaviour — a waveform that moves with the
 *      voice, an interim transcript, and later a spoken turn that ends when the
 *      user stops rather than when they click — needs the samples WHILE they
 *      arrive. No amount of work downstream recovers that from a blob.
 *
 * So capture produces a stream of fixed-size frames, and this module owns the
 * arithmetic over them. It is pure: no `AudioContext`, no `navigator`, no
 * timers. That is what makes resampling, framing, level metering and WAV
 * encoding testable without a microphone — the parts that are historically
 * verified by clicking, which is to say not verified at all.
 *
 * FRAME SIZE IS 20 ms AND THAT IS NOT ARBITRARY. It divides evenly into 16 kHz
 * (320 samples), it is the granularity every voice-activity detector in the
 * field uses, and it is short enough that a waveform driven from it looks
 * continuous to the eye. One frame size serves the meter, the detector, and the
 * eventual streaming uploader, so they can never disagree about a boundary.
 */

/** What every transcriber in the product decodes. Not a preference — a contract. */
export const CODEVALANCHE_VOICE_TARGET_SAMPLE_RATE = 16_000

/** 20 ms. See the header: one boundary, shared by meter, detector and uploader. */
export const CODEVALANCHE_VOICE_FRAME_SAMPLES = 320

export const CODEVALANCHE_VOICE_FRAME_MS =
  (CODEVALANCHE_VOICE_FRAME_SAMPLES / CODEVALANCHE_VOICE_TARGET_SAMPLE_RATE) * 1000

/** Mono. Stereo doubles the bytes and every engine downmixes it anyway. */
export const CODEVALANCHE_VOICE_CHANNELS = 1

/** 16-bit signed PCM: the only width the WAV header below claims. */
export const CODEVALANCHE_VOICE_BITS_PER_SAMPLE = 16

/**
 * One 20 ms slice of microphone, plus the two numbers a surface needs about it.
 *
 * `rms` and `peak` are computed HERE, while the float samples are already in
 * hand, rather than recomputed by each consumer. The waveform and the speech
 * detector then read the same number, so a bar can never be tall while the
 * detector calls the same instant silence.
 */
export type CodevalancheVoiceFrame = {
  /** 16-bit PCM at `CODEVALANCHE_VOICE_TARGET_SAMPLE_RATE`, exactly one frame long. */
  readonly samples: Int16Array
  /** Root-mean-square amplitude, 0..1. The honest loudness of this frame. */
  readonly rms: number
  /** Largest absolute amplitude, 0..1. Catches clicks an RMS average hides. */
  readonly peak: number

  /** Optional fresh local neural VAD score. Null/absent keeps the RMS detector. */
  readonly speechProbability?: number | null
  /** Coincidence with the actual playback waveform. Missing when the output is unavailable or ambiguous. */
  readonly outputMatch?: "echo" | "independent"
}

/**
 * Converts one float block (what an `AudioWorklet` hands over) into PCM16.
 *
 * Clamps before scaling. A float sample outside [-1, 1] is legal in the Web
 * Audio graph — gain nodes and some drivers produce it — and multiplying it
 * unclamped wraps the integer, which is heard as a loud click and read by the
 * detector as speech. Clamping first is the difference between clipping (ugly)
 * and wrapping (a fabricated transient).
 */
export function encodeCodevalancheVoicePcm16(samples: Float32Array): Int16Array {
  const encoded = new Int16Array(samples.length)
  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index] ?? 0
    const clamped = sample > 1 ? 1 : sample < -1 ? -1 : sample
    // Asymmetric on purpose: 16-bit PCM spans -32768..32767, so the negative
    // side gets the larger multiplier. Using 32767 for both loses a bit of
    // headroom; using 32768 for both overflows on a full-scale negative peak.
    encoded[index] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff
  }
  return encoded
}

/** PCM16 back to floats. Used by tests and by anything that re-meters stored audio. */
export function decodeCodevalancheVoicePcm16(samples: Int16Array): Float32Array {
  const decoded = new Float32Array(samples.length)
  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index] ?? 0
    decoded[index] = sample < 0 ? sample / 0x8000 : sample / 0x7fff
  }
  return decoded
}

/**
 * Linear resample to the target rate.
 *
 * WHY THIS EXISTS AT ALL. Codevalanche asks for a 16 kHz `AudioContext`, and
 * Chromium usually obliges — but "usually" is not a contract. Some drivers pin
 * the context to the hardware rate (44.1 or 48 kHz) and report it after the
 * fact, and a few report a rate that is not even a clean multiple. Audio
 * captured at 48 kHz and handed to a decoder expecting 16 kHz is not slightly
 * wrong: it is three times too fast, and the transcript comes back as
 * confident nonsense rather than as an error. So the real rate is read from the
 * context and reconciled here.
 *
 * Linear interpolation, not a windowed sinc. Speech is band-limited well below
 * 8 kHz and the input is already anti-alias filtered by the browser's own
 * pipeline; the audible difference does not survive a 16 kHz decode, and a
 * proper resampler is a dependency and a latency budget this does not need.
 */
export function resampleCodevalancheVoiceAudio(
  samples: Float32Array,
  sourceSampleRate: number,
  targetSampleRate: number = CODEVALANCHE_VOICE_TARGET_SAMPLE_RATE,
  destination?: Float32Array,
): Float32Array {
  if (!Number.isFinite(sourceSampleRate) || sourceSampleRate <= 0) {
    throw new Error("Source sample rate must be a positive, finite number.")
  }
  if (!Number.isFinite(targetSampleRate) || targetSampleRate <= 0) {
    throw new Error("Target sample rate must be a positive, finite number.")
  }
  if (sourceSampleRate === targetSampleRate || samples.length === 0) {
    return samples
  }

  const ratio = sourceSampleRate / targetSampleRate
  const outputLength = Math.max(1, Math.floor(samples.length / ratio))
  const resampled = destination?.length === outputLength ? destination : new Float32Array(outputLength)
  for (let index = 0; index < outputLength; index += 1) {
    const position = index * ratio
    const left = Math.floor(position)
    const right = left + 1
    const weight = position - left
    const leftSample = samples[left] ?? 0
    // The final output sample can land past the last input sample; holding the
    // last value beats interpolating toward an implicit zero, which would put a
    // fabricated fade on the end of every block and, block after block, a 50 Hz
    // buzz across the whole recording.
    const rightSample = right < samples.length ? (samples[right] ?? 0) : leftSample
    resampled[index] = leftSample + (rightSample - leftSample) * weight
  }
  return resampled
}

/** A continuous capture keeps its source phase across worklet messages. */
export class CodevalancheVoiceAudioResampler {
  private pending = new Float32Array(0)
  private sourceOffset = 0
  private sourceCount = 0
  private outputCount = 0
  private readonly sourceRate: number
  private readonly targetRate: number

  constructor(
    sourceRate: number,
    targetRate = CODEVALANCHE_VOICE_TARGET_SAMPLE_RATE,
  ) {
    this.sourceRate = sourceRate
    this.targetRate = targetRate
    // Use the same rate contract as the one-shot resampler.
    resampleCodevalancheVoiceAudio(new Float32Array(0), sourceRate, targetRate)
  }

  push(samples: Float32Array): Float32Array {
    if (this.sourceRate === this.targetRate) return samples
    const combined = new Float32Array(this.pending.length + samples.length)
    combined.set(this.pending)
    combined.set(samples, this.pending.length)
    this.pending = combined
    this.sourceCount += samples.length
    return this.read(false)
  }

  flush(): Float32Array {
    const tail = this.read(true)
    this.reset()
    return tail
  }

  reset(): void {
    this.pending = new Float32Array(0)
    this.sourceOffset = this.sourceCount = this.outputCount = 0
  }

  private read(final: boolean): Float32Array {
    const wanted = Math.floor(this.sourceCount * this.targetRate / this.sourceRate)
    const output = new Float32Array(wanted - this.outputCount)
    let written = 0
    while (this.outputCount < wanted) {
      const position = this.outputCount * this.sourceRate / this.targetRate
      const absoluteLeft = Math.floor(position)
      const left = absoluteLeft - this.sourceOffset
      const weight = position - absoluteLeft
      if (!final && weight > 0 && left + 1 >= this.pending.length) break
      const first = this.pending[left] ?? 0
      const next = this.pending[left + 1] ?? first
      output[written++] = first + (next - first) * weight
      this.outputCount++
    }
    const consumed = Math.min(this.pending.length,
      Math.floor(this.outputCount * this.sourceRate / this.targetRate) - this.sourceOffset)
    this.pending = this.pending.slice(consumed)
    this.sourceOffset += consumed
    return written === output.length ? output : output.slice(0, written)
  }
}

/** RMS over a block, 0..1. The loudness a level meter should show. */
export function measureCodevalancheVoiceRms(samples: Float32Array): number {
  if (samples.length === 0) return 0
  let sumOfSquares = 0
  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index] ?? 0
    sumOfSquares += sample * sample
  }
  return Math.sqrt(sumOfSquares / samples.length)
}

/** Largest absolute amplitude in a block, 0..1. */
export function measureCodevalancheVoicePeak(samples: Float32Array): number {
  let peak = 0
  for (let index = 0; index < samples.length; index += 1) {
    const magnitude = Math.abs(samples[index] ?? 0)
    if (magnitude > peak) peak = magnitude
  }
  return peak > 1 ? 1 : peak
}

/**
 * Accumulates arbitrary-length blocks and emits fixed-size frames.
 *
 * THE DEFECT THIS PREVENTS. An `AudioWorklet` delivers 128 samples per call at
 * the context rate; after resampling to 16 kHz that is roughly 42 — never the
 * 320 a frame needs, and never a constant. Code that treats each callback as a
 * frame produces frames of drifting length, which makes every duration derived
 * from a frame count wrong and makes the speech detector's hangover counter
 * measure an interval that changes with the sound card.
 *
 * So blocks go in, whole frames come out, and the remainder is carried. The
 * carry is the entire point: it is what stops a sample from being dropped or
 * counted twice at every block boundary.
 */
export class CodevalancheVoiceFrameAssembler {
  #carry: Float32Array = new Float32Array(0)
  readonly #frameSamples: number

  constructor(frameSamples: number = CODEVALANCHE_VOICE_FRAME_SAMPLES) {
    if (!Number.isSafeInteger(frameSamples) || frameSamples <= 0) {
      throw new Error("Frame size must be a positive integer number of samples.")
    }
    this.#frameSamples = frameSamples
  }

  /** How many samples are held back waiting for the rest of their frame. */
  get pendingSamples(): number {
    return this.#carry.length
  }

  /** Feeds one block and returns every whole frame it completed. */
  push(block: Float32Array): CodevalancheVoiceFrame[] {
    if (block.length === 0) return []

    const combined = new Float32Array(this.#carry.length + block.length)
    combined.set(this.#carry, 0)
    combined.set(block, this.#carry.length)

    const frames: CodevalancheVoiceFrame[] = []
    let offset = 0
    while (combined.length - offset >= this.#frameSamples) {
      const slice = combined.subarray(offset, offset + this.#frameSamples)
      frames.push({
        samples: encodeCodevalancheVoicePcm16(slice),
        rms: measureCodevalancheVoiceRms(slice),
        peak: measureCodevalancheVoicePeak(slice),
      })
      offset += this.#frameSamples
    }
    // `slice` copies; `subarray` would keep the whole combined buffer alive
    // through the carry for as long as the recording lasts.
    this.#carry = combined.slice(offset)
    return frames
  }

  /**
   * Emits the final partial frame, zero-padded, and empties the carry.
   *
   * Without this the last fraction of a second — often the end of the last
   * word — is silently discarded at stop. Padding with silence is correct here:
   * the alternative is a frame shorter than every other frame, which breaks the
   * one invariant the rest of the pipeline is allowed to rely on.
   */
  flush(): CodevalancheVoiceFrame | null {
    if (this.#carry.length === 0) return null
    const padded = new Float32Array(this.#frameSamples)
    padded.set(this.#carry, 0)
    this.#carry = new Float32Array(0)
    return {
      samples: encodeCodevalancheVoicePcm16(padded),
      rms: measureCodevalancheVoiceRms(padded),
      peak: measureCodevalancheVoicePeak(padded),
    }
  }

  /** Drops everything held. Called on discard so abandoned audio does not linger. */
  reset(): void {
    this.#carry = new Float32Array(0)
  }
}

/** Total sample count across frames — the only honest source of duration. */
export function countCodevalancheVoiceFrameSamples(frames: readonly CodevalancheVoiceFrame[]): number {
  let total = 0
  for (const frame of frames) total += frame.samples.length
  return total
}

/**
 * Duration from samples, not from the wall clock.
 *
 * A timer measures how long the user held the button, which includes the gap
 * before the device actually opened and any moment the audio thread stalled.
 * Sample count measures how much audio exists. When the two disagree, the
 * bounds must be enforced against the audio — otherwise a stalled capture
 * reports five minutes of recording to the admission gate while carrying two
 * minutes of sound, and the refusal message lies about why.
 */
export function measureCodevalancheVoiceDurationMs(
  sampleCount: number,
  sampleRate: number = CODEVALANCHE_VOICE_TARGET_SAMPLE_RATE,
): number {
  if (!Number.isFinite(sampleCount) || sampleCount <= 0) return 0
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) return 0
  return Math.round((sampleCount / sampleRate) * 1000)
}

/**
 * Writes a canonical 44-byte RIFF/WAVE header followed by the PCM payload.
 *
 * WHY WAV, WHEN THE BROWSER OFFERS OPUS. Because every transcription target
 * Codevalanche can reach accepts 16 kHz mono WAV and none of them agree on anything
 * else: whisper.cpp's server wants PCM, the OpenAI-shaped `/v1/audio/
 * transcriptions` endpoints accept it directly, and a hosted engine that
 * prefers opus can still decode it. Encoding here — from samples that are
 * already at the right rate — means there is exactly one audio format in the
 * product, and no step anywhere that has to guess what a container holds.
 *
 * The size cost is real and accepted: 16-bit 16 kHz mono is 32 KB/s, so the
 * five-minute bound lands near 9.6 MB, just inside the 10 MiB upload limit.
 * That is not a coincidence — see `codevalancheVoiceUploadAdmission.ts`.
 */
export function encodeCodevalancheVoiceWav(
  frames: readonly CodevalancheVoiceFrame[],
  sampleRate: number = CODEVALANCHE_VOICE_TARGET_SAMPLE_RATE,
): Uint8Array {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new Error("WAV sample rate must be a positive, finite number.")
  }

  const sampleCount = countCodevalancheVoiceFrameSamples(frames)
  const bytesPerSample = CODEVALANCHE_VOICE_BITS_PER_SAMPLE / 8
  const dataBytes = sampleCount * bytesPerSample * CODEVALANCHE_VOICE_CHANNELS
  const buffer = new ArrayBuffer(44 + dataBytes)
  const view = new DataView(buffer)

  const writeAscii = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index += 1) {
      view.setUint8(offset + index, text.charCodeAt(index))
    }
  }

  const byteRate = sampleRate * CODEVALANCHE_VOICE_CHANNELS * bytesPerSample
  writeAscii(0, "RIFF")
  view.setUint32(4, 36 + dataBytes, true)
  writeAscii(8, "WAVE")
  writeAscii(12, "fmt ")
  view.setUint32(16, 16, true) // PCM fmt chunk length
  view.setUint16(20, 1, true) // format 1 = uncompressed PCM
  view.setUint16(22, CODEVALANCHE_VOICE_CHANNELS, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, byteRate, true)
  view.setUint16(32, CODEVALANCHE_VOICE_CHANNELS * bytesPerSample, true) // block align
  view.setUint16(34, CODEVALANCHE_VOICE_BITS_PER_SAMPLE, true)
  writeAscii(36, "data")
  view.setUint32(40, dataBytes, true)

  let offset = 44
  for (const frame of frames) {
    for (let index = 0; index < frame.samples.length; index += 1) {
      view.setInt16(offset, frame.samples[index] ?? 0, true)
      offset += 2
    }
  }
  return new Uint8Array(buffer)
}

/** Cheap structural check that bytes are the WAV this module produces. */
export function isCodevalancheVoiceWav(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 44) return false
  const ascii = (offset: number) =>
    String.fromCharCode(
      bytes[offset] ?? 0,
      bytes[offset + 1] ?? 0,
      bytes[offset + 2] ?? 0,
      bytes[offset + 3] ?? 0,
    )
  return ascii(0) === "RIFF" && ascii(8) === "WAVE"
}
