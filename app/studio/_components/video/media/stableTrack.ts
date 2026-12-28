import { filmColors } from "../../../../../lib/desktop/video/demoMotion.ts"
import { cleanup } from "../../../../../lib/desktop/video/cleanup.ts"
import { MixError } from "../../../../../lib/desktop/video/error.ts"
import { frameScaler, scalerScript } from "./stableTrackWorker.ts"

type FrameApis = {
  MediaStreamTrackProcessor?: new (init: {track:MediaStreamTrack, maxBufferSize:number}) =>
    { readable: ReadableStream<VideoFrame> }
  MediaStreamTrackGenerator?: new (init: {kind:"video"}) =>
    MediaStreamTrack & { writable: WritableStream<VideoFrame> }
}
type StableTrack = { track: MediaStreamTrack, stop: () => void, resumeAfterDialog?: () => void }

// Only the fixed-size conversion moves off the UI thread. The caller retains
// ownership of the input, the recording and the permission indicator.
export function stableTrack(input: MediaStreamTrack, failed: () => void): StableTrack {
  const { MediaStreamTrackProcessor: Processor, MediaStreamTrackGenerator: Generator } = globalThis as FrameApis
  const settings = input.getSettings()
  const original = { track: input, stop: () => {} }
  if (!Processor || !Generator || !settings.width || !settings.height ||
    typeof OffscreenCanvas === "undefined" || typeof VideoFrame === "undefined") return original

  const scale = Math.min(1, 1920 / settings.width, 1080 / settings.height)
  const width = Math.max(2, 2 * Math.floor(settings.width * scale / 2))
  const height = Math.max(2, 2 * Math.floor(settings.height * scale / 2))
  let readable: ReadableStream<VideoFrame>
  try {
    readable = new Processor({ track: input, maxBufferSize: 2 }).readable
  } catch {
    return original
  }
  let track: InstanceType<typeof Generator>
  try {
    track = new Generator({ kind: "video" })
  } catch {
    void cleanup("frames", () => readable.cancel())
    return original
  }
  const writable = track.writable
  let worker: Worker | undefined
  let url: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let local: ReturnType<typeof frameScaler> | undefined
  let transferred = false, stopped = false

  // A static screen is legitimate. Liveness does not depend on frame rate:
  // after a quiet period ask the worker once, and fail if no answer comes.
  function ask() {
    timer = setTimeout(() => {
      worker?.postMessage("ask")
      timer = setTimeout(fail, 6000)
    }, 2000)
  }
  function revoke() {
    if (url) URL.revokeObjectURL(url)
    url = undefined
  }
  function disposeWorker() {
    clearTimeout(timer)
    if (worker) {
      worker.onmessage = worker.onerror = worker.onmessageerror = null
      worker.terminate()
      worker = undefined
    }
    revoke()
  }
  function stop() {
    if (stopped) return
    stopped = true
    disposeWorker()
    local?.stop()
    if (!readable.locked) void cleanup("frames", () => readable.cancel())
    track.stop()
  }
  function fail() {
    if (stopped) return
    stop()
    if (input.readyState === "live") failed()
  }

  // A rejected Worker/CSP or unsupported stream transfer is recoverable while
  // both endpoints remain here. Never try to reuse a detached stream.
  function fallback() {
    if (stopped || local) return
    disposeWorker()
    if (transferred || readable.locked || writable.locked) return fail()
    try {
      local = frameScaler(width, height, filmColors.letterbox)
      void local.run(readable, writable).then(stop, fail)
      const check = () => {
        if (stopped) return
        if (local?.stalled()) return fail()
        timer = setTimeout(check, 2000)
      }
      check()
    } catch {
      queueMicrotask(fail)
    }
  }

  try {
    if (typeof Worker === "undefined") throw new MixError("worker_unavailable")
    url = URL.createObjectURL(new Blob([scalerScript(width, height, filmColors.letterbox)], { type: "text/javascript" }))
    worker = new Worker(url)
    worker.onerror = event => {
      event.preventDefault()
      fallback()
    }
    worker.onmessageerror = fallback
    worker.onmessage = ({ data }) => {
      if (stopped || !worker) return
      clearTimeout(timer)
      if (!transferred && data === "ready") {
        revoke()
        try {
          worker.postMessage({ readable, writable }, [readable, writable])
          transferred = true
        } catch {
          return fallback()
        }
      } else if (data === "ended") return stop()
      else if (data !== "alive" || !transferred) return fallback()
      ask()
    }
    timer = setTimeout(fallback, 2000)
  } catch {
    fallback()
  }
  return { track, stop, resumeAfterDialog() {
    if (stopped) return
    if (local) local.resumeAfterDialog()
    else if (transferred) {
      clearTimeout(timer)
      ask()
    }
  } }
}
