import { MixError } from "../../../../lib/desktop/video/error.ts"
import { type Montage, type MixVariant } from "../../../../lib/desktop/video/model.ts"
import { playbackDemo } from "../../../../lib/desktop/video/demoMotion.ts"
import { draw, playSequence, size } from "./player.ts"
import { mountedCaptions } from "../../../../lib/desktop/video/captions.ts"
import { mixGain, outputFps } from "../../../../lib/desktop/video/renderPlan.ts"
export { mixGain } from "../../../../lib/desktop/video/renderPlan.ts"

// Real-time fallback for browsers without the offline encoder.
export function recordingType() {
  return typeof MediaRecorder !== "undefined" && ["video/mp4;codecs=avc1.420028,mp4a.40.2","video/mp4;codecs=avc1,mp4a.40.2"]
    .find(type => MediaRecorder.isTypeSupported(type)) || ""
}
export async function recordProof(url: string, m: Montage, v: MixVariant, signal: AbortSignal, progress: (ms: number) => void) {
  const mimeType = recordingType()
  if (!mimeType || document.hidden) throw new MixError("recorder")
  const canvas = Object.assign(document.createElement("canvas"), size(v))
  const video = document.createElement("video")
  const audio = new AudioContext({ sampleRate: 48000 })
  const stream = canvas.captureStream(outputFps)
  const mix = audio.createMediaStreamDestination()
  const gain = audio.createGain()
  audio.createMediaElementSource(video).connect(gain).connect(mix)
  stream.addTrack(mix.stream.getAudioTracks()[0])
  const local = new AbortController()
  const cancel = () => { local.abort(); video.pause() }
  const visible = () => { if (document.hidden) cancel() }
  document.addEventListener("visibilitychange", visible)
  signal.addEventListener("abort", cancel, { once: true })
  let recorder: MediaRecorder | undefined
  try {
    signal.throwIfAborted()
    await audio.resume()
    video.preload = "auto"
    video.src = url
    const chunks: Blob[] = []
    const capture = recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 7500000, audioBitsPerSecond: 128000 })
    capture.ondataavailable = e => { if (e.data.size) chunks.push(e.data) }
    capture.onerror = cancel
    const captions = mountedCaptions(m)
    await playSequence(video, m, 0, local.signal, ms => {
      gain.gain.value=mixGain(m,ms)
      draw(canvas, video, v, captions.find(c => c.startMs <= ms && ms < c.endMs), ms, playbackDemo(m), m.demo ? draw.sourceTime(m, ms) : undefined)
      progress(ms)
    }, active => {
      if (active && capture.state === "inactive") capture.start(1000)
      else if (active && capture.state === "paused") capture.resume()
      else if (!active && capture.state === "recording") capture.pause()
    })
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new MixError("timeout")), 10000)
      capture.onstop = () => { clearTimeout(timer); resolve() }
      capture.stop()
    })
    local.signal.throwIfAborted()
    if (!chunks.length) throw new MixError("empty")
    return new Blob(chunks, { type: "video/mp4" })
  } finally {
    signal.removeEventListener("abort", cancel)
    document.removeEventListener("visibilitychange", visible)
    if (recorder && recorder.state !== "inactive") recorder.stop()
    video.pause()
    video.removeAttribute("src")
    video.load()
    stream.getTracks().forEach(track => track.stop())
    await audio.close()
  }
}
