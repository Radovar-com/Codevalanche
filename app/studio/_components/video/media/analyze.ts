import {
  checkClipMetadata,
  ClipMediaError,
  hasMp4Header,
  isQuiet,
  isStill,
  pauseCandidates,
} from "./activity.ts"
import { decodeAudio, isoVideoCodec, NoAudioTrack } from "./decodeAudio.ts"
import { acceptsQuickTime, browserExportOnly } from "./inputFormats.ts"
import { verifyImport } from "./verifyImport.ts"
import { openSequence, type Sequence } from "./sequence.ts"
import type { Interval } from "../../../../../lib/desktop/video/timeline.ts"
import { maxSourceBytes } from "../../../../../lib/desktop/video/renderPlan.ts"

export { ClipMediaError }

export type ClipAnalysis = {
  duration: number
  width: number
  height: number
  peaks?: number[]
  thumbnails: { time: number; url: string }[]
  pauses: Interval[]
  audio: "decoded" | "absent" | "unknown"
}

type AudioAnalysis = { peaks?: number[]; audio: ClipAnalysis["audio"]; quiet: boolean[] }

function waitForFrame(
  video: HTMLVideoElement, event: "loadeddata" | "seeked", signal: AbortSignal, start: () => void,
): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer)
      video.removeEventListener(event, ready)
      video.removeEventListener("error", failed)
      signal.removeEventListener("abort", cancel)
      if (error) reject(error)
      else resolve()
    }
    const ready = () => finish()
    const failed = () => finish(new ClipMediaError("decode"))
    const cancel = () => finish(new DOMException("Aborted", "AbortError"))
    const timer = setTimeout(() => finish(new ClipMediaError("timeout")), 12_000)
    signal.addEventListener("abort", cancel, { once: true })
    video.addEventListener(event, ready)
    video.addEventListener("error", failed)
    try {
      start()
    } catch {
      failed()
    }
  })
}

async function readAudio(file: File, signal: AbortSignal, duration: number, interval: number,
  probe?: HTMLVideoElement): Promise<AudioAnalysis> {
  let buffer: AudioBuffer
  try {
    buffer = await decodeAudio(file, signal, probe ? 48_000 : 16_000, duration)
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof NoAudioTrack) {
      if (probe) await verifyImport(probe, undefined, signal)
      return { audio: "absent", quiet: [] }
    }
    if (probe) throw error
    return { audio: "unknown", quiet: [] }
  }
  if (probe) await verifyImport(probe, buffer, signal)
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i))
  const step = buffer.sampleRate * interval
  // Keep only the decisions during video seeks, not five minutes of decoded PCM.
  const quiet = Array.from({ length: Math.floor(duration / interval) }, (_, i) =>
    isQuiet(channels, i * step, (i + 1) * step))
  // Retain a small envelope, never the source PCM. Maximum 15k bins.
  const bin=buffer.sampleRate/50
  const peaks=Array.from({length:Math.ceil(buffer.length/bin)},(_,i)=>{
    let peak=0
    for(const samples of channels){
      const end=Math.min(samples.length,(i+1)*bin)
      for(let j=i*bin;j<end;j++)peak=Math.max(peak,Math.abs(samples[j]))
    }
    return Math.min(1,Math.sqrt(peak))
  })
  return { audio: "decoded", quiet, peaks }
}

async function sample(
  video: HTMLVideoElement, signal: AbortSignal, sound: AudioAnalysis, interval: number, silentRecording: boolean,
  sequence?: Sequence,
): Promise<ClipAnalysis> {
  const { duration, videoWidth: width, videoHeight: height } = video
  const canvas = document.createElement("canvas")
  const scale = Math.min(1, 192 / Math.max(width, height))
  canvas.width = Math.max(1, Math.round(width * scale))
  canvas.height = Math.max(1, Math.round(height * scale))
  const context = canvas.getContext("2d", { alpha: false, willReadFrequently: true })
  if (!context) throw new ClipMediaError("decode")

  const { audio, quiet } = sound
  const thumbnails: ClipAnalysis["thumbnails"] = []
  let previous: Uint8ClampedArray | undefined
  let reuseUntil = -1
  let baseline: Uint8ClampedArray | undefined
  const count = Math.floor(duration / interval)
  const stride = Math.max(1, Math.ceil((count + 1) / 24))
  const quietAndStill = Array.from({ length: count }, (_, i) =>
    audio === "absent" || quiet[i] === true)
  for (let i = 0; i <= count; i++) {
    signal.throwIfAborted()
    // Both endpoints of every quiet interval need a frame. Elsewhere only
    // seek for thumbnails, avoiding up to 600 seeks on continuous speech.
    const compare = quietAndStill[i - 1] || quietAndStill[i]
    if (!compare && i % stride !== 0) continue
    // Avoid a seek to the end of the stream, where there is no frame.
    const time = Math.min(i * interval, Math.max(0, duration - 0.01))
    let image: VideoFrame | HTMLVideoElement = video
    if (sequence) {
      image = await sequence.frameAt(time * 1000)
    } else if (time * 1_000_000 + 1 >= reuseUntil) {
      if (i) await waitForFrame(video, "seeked", signal, () => { video.currentTime = time })
      if (silentRecording && typeof VideoFrame !== "undefined" && video.readyState >= 2) {
        const frame = new VideoFrame(video)
        reuseUntil = frame.duration && frame.timestamp <= time * 1_000_000
          ? frame.timestamp + frame.duration : -1
        frame.close()
      }
    }
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    if (i % stride === 0) thumbnails.push({ time, url: canvas.toDataURL("image/jpeg", 0.76) })
    if (!compare) continue
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data
    if (quietAndStill[i - 1]) {
      const still = !!previous && isStill(previous, pixels, silentRecording)
      // Check slow changes against the first frame of the run as well.
      quietAndStill[i - 1] = still && (!baseline || isStill(baseline, pixels, true))
    }
    if (silentRecording && !quietAndStill[i - 1]) baseline = pixels
    previous = pixels
  }
  return { duration, width, height, peaks:sound.peaks, thumbnails, pauses: pauseCandidates(quietAndStill, interval, silentRecording), audio }
}

/** All analysis stays in the renderer. The caller owns playback and its own URL. */
export async function analyze(file: File, signal: AbortSignal, silentRecording = false): Promise<ClipAnalysis> {
  signal.throwIfAborted()
  if (!/\.(mp4|mov|webm)$/iu.test(file.name) || !file.size || file.size > maxSourceBytes) throw new ClipMediaError("format")
  const webm = /\.webm$/iu.test(file.name), mov = /\.mov$/iu.test(file.name)
  const header = new Uint8Array(await file.slice(0, 128).arrayBuffer())
  signal.throwIfAborted()
  // Do not admit renamed MP4s as MOV or a bare ftyp box as a movie.
  const identified = webm ? header.length >= 16 && new DataView(header.buffer).getUint32(0) === 0x1a45dfa3
    : mov ? acceptsQuickTime(header) : !acceptsQuickTime(header) && hasMp4Header(header)
  if (!identified || (!webm && new DataView(header.buffer).getUint32(0) + 16 > file.size))
    throw new ClipMediaError("format")
  if (typeof document === "undefined") throw new ClipMediaError("decode")

  const video = document.createElement("video")
  video.preload = "auto"
  video.muted = true
  video.playsInline = true
  const url = URL.createObjectURL(file)
  try {
    const codec = webm ? "webm" : await isoVideoCodec(file, signal)
    const hevc = codec === "hvc1" || codec === "hev1"
    const extended = webm || mov || hevc
    if (mov && !["avc1", "hvc1", "hev1"].includes(codec)) throw new ClipMediaError("format")
    await waitForFrame(video, "loadeddata", signal, () => { video.src = url })
    checkClipMetadata(video.duration, video.videoWidth, video.videoHeight)
    const interval = video.duration > 60 ? 0.5 : 0.25
    // An empty HTML audioTracks list can also indicate an unsupported codec.
    // Only the recorder itself knows whether it omitted the microphone.
    const sound: AudioAnalysis = !extended && silentRecording ? { audio: "absent", quiet: [] }
      : await readAudio(file, signal, video.duration, interval, extended ? video : undefined)
    if (extended) browserExportOnly.add(file)
    signal.throwIfAborted()
    // Sample sparse screen recordings by presentation time. Avoid repeatedly seeking
    // back to a key frame and decoding the same frames in the media element.
    if (typeof VideoDecoder !== "undefined" && (hevc || silentRecording || sound.audio==="absent" || video.duration<=60)) {
      let sequence: Sequence | undefined
      try {
        sequence = await openSequence(file,signal)
        return await sample(video,signal,sound,interval,silentRecording,sequence)
      } catch (error) {
        signal.throwIfAborted()
        if (hevc) throw error
      } finally { sequence?.close() }
    }
    return await sample(video, signal, sound, interval, silentRecording)
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof ClipMediaError) throw error
    throw new ClipMediaError("decode")
  } finally {
    video.removeAttribute("src")
    video.load()
    URL.revokeObjectURL(url)
  }
}
