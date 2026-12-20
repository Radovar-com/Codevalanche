import { readFile } from "node:fs/promises"
import path from "node:path"

import { isCodevalancheNaturalVoiceLanguage, type CodevalancheNaturalVoiceLanguage } from "./codevalancheNaturalVoiceContract.ts"

// Adapted from Supertonic's MIT-licensed Node and Python inference helpers:
// https://github.com/supertone-oss-archive/supertonic/blob/1e9799e964ea4c0dad7cde993b65c3c813a7b373/nodejs/helper.js
// The model weights are separate OpenRAIL-M assets. This file loads only local assets.

type Ort = typeof import("onnxruntime-node")
type Tensor = import("onnxruntime-node").Tensor
type Session = import("onnxruntime-node").InferenceSession
type VoiceId = "F1" | "M1"

export type CodevalancheNaturalVoiceRuntime = {
  synthesize(input: { text: string; voiceId: VoiceId; rate: number; language?: CodevalancheNaturalVoiceLanguage; signal?: AbortSignal }): Promise<Uint8Array>
  dispose(): Promise<void>
}

const MAX_TEXT_CHARS = 300
const MAX_SECONDS = 30
const DENOISE_STEPS = 8
const EMOJI = /[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}\u{1F700}-\u{1F77F}\u{1F780}-\u{1F7FF}\u{1F800}-\u{1F8FF}\u{1F900}-\u{1F9FF}\u{1FA00}-\u{1FA6F}\u{1FA70}-\u{1FAFF}\u{2600}-\u{26FF}\u{1F1E6}-\u{1F1FF}]+/gu

/**
 * Supertonic 3 is told the language by wrapping the text in its tag, as its
 * SDK does with `lang`: `<ro>…</ro>` reads Romanian as Romanian. The English
 * spellings-out ("e.g.,", "@") apply to English only.
 */
export function normalizeCodevalancheNaturalVoiceText(text: string, language: CodevalancheNaturalVoiceLanguage = "en"): string {
  if (!isCodevalancheNaturalVoiceLanguage(language)) throw new Error("Natural voice language is not supported")
  if (typeof text !== "string" || !text.trim() || text.length > MAX_TEXT_CHARS) {
    throw new Error(`Natural voice text must contain 1–${MAX_TEXT_CHARS} characters`)
  }
  let result = text.normalize("NFKD").replace(EMOJI, "")
  for (const [from, to] of Object.entries({
    "–": "-", "‑": "-", "—": "-", "_": " ", "“": '"', "”": '"', "‘": "'", "’": "'",
    "´": "'", "`": "'", "[": " ", "]": " ", "|": " ", "/": " ", "#": " ", "→": " ", "←": " ",
  })) result = result.replaceAll(from, to)
  result = result.replace(/[♥☆♡©\\]/g, "")
  if (language === "en") {
    result = result.replaceAll("@", " at ").replaceAll("e.g.,", "for example, ").replaceAll("i.e.,", "that is, ")
  }
  result = result
    .replace(/ ([,.!?;:'])/g, "$1")
    .replace(/""+/g, '"')
    .replace(/''+/g, "'")
    .replace(/\s+/g, " ")
    .trim()
  if (!result) throw new Error("Natural voice text has no speakable characters")
  if (!/[.!?;:,'"')\]}…。」』】〉》›»]$/.test(result)) result += "."
  return `<${language}>${result}</${language}>`
}

export function encodeCodevalancheNaturalVoiceWav(samples: Float32Array, sampleRate: number): Uint8Array {
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0 || sampleRate > 192_000) {
    throw new Error("Invalid natural voice sample rate")
  }
  if (!samples.length || samples.length > sampleRate * MAX_SECONDS) {
    throw new Error("Natural voice audio duration exceeds the limit")
  }
  const wav = Buffer.alloc(44 + samples.length * 2)
  wav.write("RIFF", 0)
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write("WAVEfmt ", 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(sampleRate, 24)
  wav.writeUInt32LE(sampleRate * 2, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write("data", 36)
  wav.writeUInt32LE(samples.length * 2, 40)
  for (let i = 0; i < samples.length; i++) {
    const value = samples[i]
    if (!Number.isFinite(value)) throw new Error("Natural voice audio contains a non-finite sample")
    const clamped = Math.max(-1, Math.min(1, value))
    wav.writeInt16LE(clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767), 44 + i * 2)
  }
  return wav
}

export function trimCodevalancheNaturalVoiceSamples(samples: Float32Array, duration: number, sampleRate: number): Float32Array {
  const count = Math.floor(duration * sampleRate)
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isSafeInteger(count) || count < 1 || count > samples.length) {
    throw new Error("Invalid natural voice predicted duration")
  }
  return samples.subarray(0, count)
}

function requireFinite(data: ArrayLike<number>, label: string, maxLength: number): void {
  if (!data.length || data.length > maxLength) throw new Error(`Invalid natural voice ${label} dimensions`)
  for (let i = 0; i < data.length; i++) {
    if (!Number.isFinite(data[i])) throw new Error(`Natural voice ${label} contains a non-finite value`)
  }
}

function parseStyle(value: unknown, ort: Ort, label: string): Tensor {
  if (!value || typeof value !== "object") throw new Error(`Invalid natural voice ${label} style`)
  const style = value as { dims?: unknown; data?: unknown }
  if (!Array.isArray(style.dims) || style.dims.length !== 3 || style.dims[0] !== 1 ||
      !style.dims.every((dim) => Number.isSafeInteger(dim) && dim > 0) ||
      style.dims.reduce((product, dim) => product * dim, 1) > 20_000 || !Array.isArray(style.data)) {
    throw new Error(`Invalid natural voice ${label} style`)
  }
  const flattened = style.data.flat(Infinity)
  if (flattened.length !== style.dims.reduce((product, dim) => product * dim, 1) ||
      !flattened.every((item) => typeof item === "number" && Number.isFinite(item))) {
    throw new Error(`Invalid natural voice ${label} style`)
  }
  return new ort.Tensor("float32", Float32Array.from(flattened), style.dims)
}

function abortIfNeeded(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new DOMException("Natural voice synthesis aborted", "AbortError")
}

function resultTensor(result: Record<string, Tensor>, name: string, maxLength: number): Tensor {
  const tensor = result[name]
  if (!tensor || !ArrayBuffer.isView(tensor.data)) throw new Error(`Invalid natural voice ${name} output`)
  requireFinite(tensor.data as Float32Array, name, maxLength)
  return tensor
}

export async function createCodevalancheNaturalVoiceRuntime(options: {
  assetsRoot: string
  threads?: number
}): Promise<CodevalancheNaturalVoiceRuntime> {
  const { assetsRoot } = options
  if (!path.isAbsolute(assetsRoot)) throw new Error("Natural voice assets root must be absolute")
  const threads = options.threads ?? 4
  if (!Number.isSafeInteger(threads) || threads < 1 || threads > 4) {
    throw new Error("Natural voice CPU threads must be between 1 and 4")
  }

  // Dynamic import keeps status/settings reads free of native ONNX loading.
  const ort = await import("onnxruntime-node")
  const onnxRoot = path.join(assetsRoot, "onnx")
  let config: { ae?: { sample_rate?: number; base_chunk_size?: number }; ttl?: { chunk_compress_factor?: number; latent_dim?: number } }
  let indexer: number[]
  const styles = {} as Record<VoiceId, { ttl: Tensor; dp: Tensor }>
  try {
    config = JSON.parse(await readFile(path.join(onnxRoot, "tts.json"), "utf8"))
    indexer = JSON.parse(await readFile(path.join(onnxRoot, "unicode_indexer.json"), "utf8"))
    for (const voiceId of ["F1", "M1"] as const) {
      const voice = JSON.parse(await readFile(path.join(assetsRoot, "voice_styles", `${voiceId}.json`), "utf8"))
      styles[voiceId] = {
        ttl: parseStyle(voice.style_ttl, ort, `${voiceId} TTL`),
        dp: parseStyle(voice.style_dp, ort, `${voiceId} duration`),
      }
    }
  } catch {
    throw new Error("Natural voice assets are missing or invalid")
  }
  const sampleRate = config.ae?.sample_rate
  const baseChunkSize = config.ae?.base_chunk_size
  const compress = config.ttl?.chunk_compress_factor
  const latentDimension = config.ttl?.latent_dim
  if (sampleRate !== 44_100 || baseChunkSize !== 512 || compress !== 6 || latentDimension !== 24 ||
      !Array.isArray(indexer) || indexer.length !== 65_536) {
    throw new Error("Unsupported natural voice model configuration")
  }

  const sessionOptions = { executionProviders: ["cpu"] as ["cpu"], intraOpNumThreads: threads, interOpNumThreads: 1 }
  const sessions: Session[] = []
  try {
    for (const filename of ["duration_predictor", "text_encoder", "vector_estimator", "vocoder"]) {
      sessions.push(await ort.InferenceSession.create(path.join(onnxRoot, `${filename}.onnx`), sessionOptions))
    }
  } catch {
    await Promise.allSettled(sessions.map((session) => session.release()))
    throw new Error("Failed to load local natural voice models")
  }
  const [durationModel, textModel, vectorModel, vocoder] = sessions
  let disposed = false
  let inFlight: Promise<Uint8Array> | null = null
  let disposal: Promise<void> | null = null

  return {
    async synthesize({ text, voiceId, rate, language, signal }) {
      if (disposed) throw new Error("Natural voice runtime has been disposed")
      if (inFlight) throw new Error("Natural voice runtime is already synthesizing")
      const run = (async () => {
      if (voiceId !== "F1" && voiceId !== "M1") throw new Error("Invalid natural voice selection")
      if (!Number.isFinite(rate) || rate < 0.5 || rate > 2) throw new Error("Natural voice rate must be between 0.5 and 2")
      abortIfNeeded(signal)
      const normalized = normalizeCodevalancheNaturalVoiceText(text, language)
      const ids = new BigInt64Array(normalized.length)
      for (let i = 0; i < normalized.length; i++) {
        const id = indexer[normalized.charCodeAt(i)]
        if (!Number.isSafeInteger(id) || id < 0) throw new Error("Natural voice text contains an unsupported character")
        ids[i] = BigInt(id)
      }
      const textIds = new ort.Tensor("int64", ids, [1, ids.length])
      const textMask = new ort.Tensor("float32", new Float32Array(ids.length).fill(1), [1, 1, ids.length])
      const style = styles[voiceId]

      abortIfNeeded(signal)
      const durationOutput = await durationModel.run({ text_ids: textIds, style_dp: style.dp, text_mask: textMask })
      abortIfNeeded(signal)
      const duration = Number(resultTensor(durationOutput, "duration", 1).data[0]) / rate
      if (!Number.isFinite(duration) || duration <= 0 || duration > MAX_SECONDS) {
        throw new Error("Natural voice predicted audio duration exceeds the limit")
      }
      const latentLength = Math.floor((duration * sampleRate + baseChunkSize * compress - 1) / (baseChunkSize * compress))
      const latentSize = latentDimension * compress * latentLength
      if (latentLength <= 0 || latentSize > latentDimension * compress * Math.ceil(MAX_SECONDS * sampleRate / (baseChunkSize * compress))) {
        throw new Error("Natural voice latent duration exceeds the limit")
      }

      abortIfNeeded(signal)
      const textOutput = await textModel.run({ text_ids: textIds, style_ttl: style.ttl, text_mask: textMask })
      abortIfNeeded(signal)
      const embedding = resultTensor(textOutput, "text_emb", ids.length * 2048)
      const latentMask = new ort.Tensor("float32", new Float32Array(latentLength).fill(1), [1, 1, latentLength])
      let noisy = new Float32Array(latentSize)
      for (let i = 0; i < noisy.length; i += 2) {
        const radius = Math.sqrt(-2 * Math.log(Math.max(Number.EPSILON, Math.random())))
        const angle = 2 * Math.PI * Math.random()
        noisy[i] = radius * Math.cos(angle)
        if (i + 1 < noisy.length) noisy[i + 1] = radius * Math.sin(angle)
      }
      const totalStep = new ort.Tensor("float32", new Float32Array([DENOISE_STEPS]), [1])
      for (let step = 0; step < DENOISE_STEPS; step++) {
        abortIfNeeded(signal)
        const output = await vectorModel.run({
          noisy_latent: new ort.Tensor("float32", noisy, [1, latentDimension * compress, latentLength]),
          text_emb: embedding,
          style_ttl: style.ttl,
          text_mask: textMask,
          latent_mask: latentMask,
          current_step: new ort.Tensor("float32", new Float32Array([step]), [1]),
          total_step: totalStep,
        })
        abortIfNeeded(signal)
        const denoised = resultTensor(output, "denoised_latent", latentSize)
        if (denoised.data.length !== latentSize) throw new Error("Invalid natural voice latent output dimensions")
        noisy = Float32Array.from(denoised.data as Float32Array)
      }
      abortIfNeeded(signal)
      const audioOutput = await vocoder.run({ latent: new ort.Tensor("float32", noisy, [1, latentDimension * compress, latentLength]) })
      abortIfNeeded(signal)
      // The vocoder emits whole compressed chunks; trim to the validated
      // predicted duration after allowing at most one padded latent chunk.
      const audio = resultTensor(audioOutput, "wav_tts", sampleRate * MAX_SECONDS + baseChunkSize * compress)
      return encodeCodevalancheNaturalVoiceWav(
        trimCodevalancheNaturalVoiceSamples(Float32Array.from(audio.data as Float32Array), duration, sampleRate),
        sampleRate,
      )
      })()
      inFlight = run
      try { return await run } finally { if (inFlight === run) inFlight = null }
    },
    async dispose() {
      if (disposal) return await disposal
      disposed = true
      const active = inFlight
      disposal = (async () => {
        if (active) await active.catch(() => {})
        await Promise.all(sessions.map((session) => session.release()))
      })()
      await disposal
    },
  }
}
