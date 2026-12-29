import { filmColors } from "../../../../../lib/desktop/video/demoMotion.ts"
import { cleanup } from "../../../../../lib/desktop/video/cleanup.ts"
// A dedicated compositor for explicitly requested webcam recordings. No camera
// frames are sent to the UI, persisted separately or used by the click tracker.
type Picture = ReadableStream<VideoFrame>
type TrackApis = {
  MediaStreamTrackProcessor?: new (init: {track: MediaStreamTrack, maxBufferSize: number}) => { readable: Picture }
  MediaStreamTrackGenerator?: new (init: {kind: "video"}) => MediaStreamTrack & { writable: WritableStream<VideoFrame> }
}

export function canComposeCamera() {
  const api = globalThis as TrackApis
  return !!api.MediaStreamTrackGenerator && !!api.MediaStreamTrackProcessor &&
    typeof Worker !== "undefined" && typeof OffscreenCanvas !== "undefined" && typeof VideoFrame !== "undefined"
}

// No external references. This function is serialized into the Blob worker.
// The inset has its own strip so it cannot hide any part of the shared surface.
function composite() {
  self.onmessage = ({ data }: MessageEvent<{
    screen: Picture, camera: Picture, output: WritableStream<VideoFrame>, width: number, height: number,
    area: { x: number, y: number, width: number, height: number }, letterbox: string
  }>) => {
    const { screen, camera, output, width, height, area, letterbox } = data
    const canvas = new OffscreenCanvas(width, height)
    const ctx = canvas.getContext("2d", { alpha: false })
    if (!ctx) throw Error("camera-canvas")
    const writer = output.getWriter()
    const readers = [screen.getReader(), camera.getReader()]
    const frames: (VideoFrame | undefined)[] = []
    let done = false, writing = false, dirty = false, first = true
    let start = 0, base = 0, last = -Infinity, timer: ReturnType<typeof setTimeout> | undefined
    let cameraAt = performance.now(), writingAt = 0
    function fail() {
      if (done) return
      done = true
      clearTimeout(timer)
      for (const frame of frames) frame?.close()
      // eslint-disable-next-line no-console -- the raw cause stays in the log; the page goes on without it
      for (const reader of readers) reader.cancel().then(undefined, reason => console.debug("[mix] frames", reason))
      self.postMessage("failed")
    }
    function schedule() {
      if (done || writing || !dirty || timer !== undefined || !frames[0] || !frames[1]) return
      timer = setTimeout(draw, Math.max(0, last + 1000 / 30 - performance.now()))
    }
    async function draw() {
      timer = undefined
      if (done) return
      const [display, lens] = frames
      if (!display || !lens || !ctx) return fail()
      writing = true
      dirty = false
      writingAt = performance.now()
      last = writingAt
      let out: VideoFrame | undefined
      try {
        ctx.fillStyle = letterbox
        ctx.fillRect(0, 0, width, height)
        const ratio = Math.min(area.width / display.displayWidth, area.height / display.displayHeight)
        const w = Math.round(display.displayWidth * ratio), h = Math.round(display.displayHeight * ratio)
        ctx.drawImage(display, area.x + Math.floor((area.width - w) / 2), area.y + Math.floor((area.height - h) / 2), w, h)
        const landscape = width >= height
        const space = landscape ? width - area.width : height - area.height
        const size = Math.floor(Math.min(space, width, height) * .9)
        const margin = Math.floor((space - size) / 2)
        const x = landscape ? area.width + margin : Math.floor((width - size) / 2)
        const y = landscape ? Math.floor((height - size) / 2) : area.height + margin
        const side = Math.min(lens.displayWidth, lens.displayHeight)
        ctx.save()
        ctx.beginPath()
        ctx.arc(x + size / 2, y + size / 2, size / 2, 0, 2 * Math.PI)
        ctx.clip()
        ctx.drawImage(lens, (lens.displayWidth-side)/2, (lens.displayHeight-side)/2, side, side, x, y, size, size)
        ctx.restore()
        out = new VideoFrame(canvas, { timestamp: base + Math.round((last - start) * 1000) })
        await writer.write(out)
        if (!done && first) { first = false; self.postMessage("composed") }
      } catch {
        fail()
      } finally {
        out?.close()
        writing = false
        answer()
        schedule()
      }
    }
    let asked = false, previousCameraAt = -1
    function answer() {
      if (!asked || first || previousCameraAt === cameraAt || (writing && performance.now() - writingAt >= 2000)) return
      asked = false
      previousCameraAt = cameraAt
      self.postMessage("alive")
    }
    async function consume(index: number) {
      try {
        while (!done) {
          const { value: frame, done: ended } = await readers[index].read()
          if (done || ended || !frame?.displayWidth || !frame.displayHeight) {
            frame?.close()
            return fail()
          }
          if (index === 0 && !frames[0]) { start = performance.now(); base = frame.timestamp }
          if (index === 1) { cameraAt = performance.now(); answer() }
          frames[index]?.close()
          frames[index] = frame
          dirty = true
          schedule()
        }
      } catch { fail() }
    }
    // The window owns the timeout. A modal dialog may block transferred
    // streams while this worker keeps running. Real stream errors still fail.
    // It asks after a quiet period; the answer waits for the next camera frame.
    self.onmessage = () => { asked = true; answer() }
    void consume(0)
    void consume(1)
  }
  self.onmessageerror = () => self.postMessage("failed")
}

export function cameraTrack(input: MediaStreamTrack, camera: MediaStreamTrack, failed: () => void) {
  const { MediaStreamTrackProcessor: Processor, MediaStreamTrackGenerator: Generator } = globalThis as TrackApis
  const { width: sw, height: sh } = input.getSettings()
  if (!Processor || !Generator || !sw || !sh || sw < 16 || sh < 16) throw Error("camera-unsupported")
  const scale = Math.min(1, 1920 / sw, 1080 / sh)
  const width = 2 * Math.floor(sw * scale / 2), height = 2 * Math.floor(sh * scale / 2)
  if (width < 16 || height < 16) throw Error("camera-size")
  const w = Math.round(width * .8), h = Math.round(height * .8)
  const area = { x: width < height ? Math.floor((width - w)/2) : 0,
    y: width < height ? 0 : Math.floor((height - h)/2), width: w, height: h }
  const track = new Generator({ kind: "video" })
  const streams: Picture[] = []
  let worker: Worker | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false, started = false
  let resolve!: () => void, reject!: (reason: Error) => void
  const ready = new Promise<void>((ok, no) => { resolve = ok; reject = no })

  function stop() {
    if (stopped) return
    stopped = true
    clearTimeout(timer)
    worker?.terminate()
    for (const stream of streams) if (!stream.locked) void cleanup("frames", () => stream.cancel())
    track.stop()
    if (!started) reject(Error("camera-unavailable"))
  }
  function fail() {
    if (stopped) return
    stop()
    if (started) failed()
  }
  function resumeAfterDialog() {
    if (stopped) return
    clearTimeout(timer)
    timer = setTimeout(() => {
      worker?.postMessage("ask")
      timer = setTimeout(fail, 4000)
    }, 1000)
  }
  try {
    streams.push(new Processor({ track: input, maxBufferSize: 1 }).readable)
    streams.push(new Processor({ track: camera, maxBufferSize: 1 }).readable)
    const url = URL.createObjectURL(new Blob(["(", composite.toString(), ")()"], { type: "text/javascript" }))
    try { worker = new Worker(url) } finally { URL.revokeObjectURL(url) }
    worker.onerror = event => { event.preventDefault(); fail() }
    worker.onmessageerror = fail
    worker.onmessage = ({ data }) => {
      if (stopped) return
      if (data === "composed" && !started) { started = true; resolve() }
      else if (data !== "alive" || !started) return fail()
      resumeAfterDialog()
    }
    const output = track.writable
    worker.postMessage({ screen: streams[0], camera: streams[1], output, width, height, area, letterbox: filmColors.letterbox }, [...streams, output])
    timer = setTimeout(fail, 8000)
  } catch { stop() }
  // Existing capture-target events are normalized to the original display.
  function project(point: { x: number, y: number }) {
    point.x = (area.x + point.x * area.width) / width
    point.y = (area.y + point.y * area.height) / height
  }
  return { track, stop, ready, project, resumeAfterDialog }
}
