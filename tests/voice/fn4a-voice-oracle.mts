/** Read-only TS oracle. Never resolves the product profile or creates a service. */
import { readFileSync } from "node:fs"
import { performance } from "node:perf_hooks"
import { normalizeCodevalancheNaturalVoiceText, encodeCodevalancheNaturalVoiceWav, trimCodevalancheNaturalVoiceSamples } from "../../lib/codevalanche/voice/codevalancheNaturalVoiceRuntime.ts"
import { encodeCodevalancheVoicePcm16, decodeCodevalancheVoicePcm16, resampleCodevalancheVoiceAudio, CodevalancheVoiceFrameAssembler, CodevalancheVoiceAudioResampler } from "../../lib/codevalanche/voice/codevalancheVoiceAudioFrames.ts"
import { CODEVALANCHE_VOICE_ACTIVITY_INITIAL_STATE, reduceCodevalancheVoiceActivity, selectCodevalancheVoiceSpeechFrames } from "../../lib/codevalanche/voice/codevalancheVoiceActivityDetection.ts"

const request = JSON.parse(readFileSync(0, "utf8"))
const started = performance.now()
const attempt = (fn: () => unknown) => { try { return { ok: true, value: fn() } } catch (e) { return { ok: false, error: (e as Error).message } } }
let result: unknown
if (request.op === "normalize") result = request.texts.map((text: string) => attempt(() => normalizeCodevalancheNaturalVoiceText(text)))
else if (request.op === "wav") result = attempt(() => Array.from(encodeCodevalancheNaturalVoiceWav(Float32Array.from(request.samples), request.rate)))
else if (request.op === "trim") result = attempt(() => Array.from(trimCodevalancheNaturalVoiceSamples(Float32Array.from(request.samples), request.duration, request.rate)))
else if (request.op === "audio") {
  const samples = Float32Array.from(request.samples)
  const resampler = new CodevalancheVoiceAudioResampler(request.sourceRate)
  const streamed: number[] = []
  let offset = 0
  for (const size of request.blocks) { streamed.push(...resampler.push(samples.subarray(offset, offset + size))); offset += size }
  streamed.push(...resampler.push(samples.subarray(offset)), ...resampler.flush())
  result = { pcm: Array.from(encodeCodevalancheVoicePcm16(samples)), decoded: Array.from(decodeCodevalancheVoicePcm16(encodeCodevalancheVoicePcm16(samples))), resampled: Array.from(resampleCodevalancheVoiceAudio(samples, request.sourceRate)), streamed }
} else if (request.op === "activity") {
  let state = CODEVALANCHE_VOICE_ACTIVITY_INITIAL_STATE
  result = request.frames.map((frame: { rms: number; speechProbability?: number }) => {
    const step = reduceCodevalancheVoiceActivity(state, { samples: new Int16Array(320), peak: frame.rms, ...frame }, request.options)
    state = step.state
    return step
  })
} else if (request.op === "corpus") {
  const bytes = readFileSync(request.wav)
  let pcm: Buffer | null = null
  for (let at = 12; at + 8 <= bytes.length;) {
    const size = bytes.readUInt32LE(at + 4)
    if (bytes.toString("ascii", at, at + 4) === "data") { pcm = bytes.subarray(at + 8, at + 8 + size); break }
    at += 8 + size + size % 2
  }
  if (!pcm) throw new Error("missing PCM data")
  const samples = Float32Array.from({ length: pcm.length / 2 }, (_, i) => pcm!.readInt16LE(i * 2) / 32768)
  const assembler = new CodevalancheVoiceFrameAssembler()
  const frames = assembler.push(samples)
  const tail = assembler.flush(); if (tail) frames.push(tail)
  const selected = selectCodevalancheVoiceSpeechFrames(frames)
  result = { hasSpeech: selected.hasSpeech, inputFrames: frames.length, retainedFrames: selected.frames.length }
} else throw new Error("Unknown oracle operation")
process.stdout.write(JSON.stringify({ result, elapsedMs: performance.now() - started }))
