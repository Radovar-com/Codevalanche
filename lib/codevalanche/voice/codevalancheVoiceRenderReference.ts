import { CODEVALANCHE_VOICE_TARGET_SAMPLE_RATE, resampleCodevalancheVoiceAudio } from "./codevalancheVoiceAudioFrames.ts"

/** Read the actual mono signal after volume changes, including the previous
 * sentence's tail during gaps. The returned samples are borrowed until the
 * next read. AnalyserNode already downmixes before recording its time series. */
export function createCodevalancheVoiceRenderReference(tap: AnalyserNode, sampleRate: number): () => Float32Array {
  const history = Math.min(32_768, Math.round(0.56 * sampleRate))
  tap.fftSize = Math.max(32, 2 ** Math.ceil(Math.log2(history)))
  const deviceSamples = new Float32Array(tap.fftSize)
  const step = sampleRate / CODEVALANCHE_VOICE_TARGET_SAMPLE_RATE
  const mono = new Float32Array(Math.floor(history / step))
  const latest = deviceSamples.subarray(deviceSamples.length - Math.ceil(mono.length * step))
  return () => {
    tap.getFloatTimeDomainData(deviceSamples)
    return resampleCodevalancheVoiceAudio(latest, sampleRate, CODEVALANCHE_VOICE_TARGET_SAMPLE_RATE, mono)
  }
}
