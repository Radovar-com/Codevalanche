// Both functions are serialized into the standalone editor's Blob worker.
// Keep their runtime dependencies explicit, including in minified builds.
type FrameStream = ReadableStream<VideoFrame>
type Output = WritableStream<VideoFrame>

export function frameScaler(width: number, height: number, letterbox: string) {
  const canvas = new OffscreenCanvas(width, height)
  const ctx = canvas.getContext("2d", { alpha: false })
  if (!ctx || typeof VideoFrame === "undefined") throw new DOMException("frame_canvas", "NotSupportedError")
  const cancel = new AbortController()
  let pending = 0
  let inFlight: VideoFrame | undefined
  let unblock: (() => void) | undefined
  let emitting: Promise<void> | undefined
  let quiet: ReturnType<typeof setTimeout> | undefined
  // Where the output clock stands: the last timestamp written and when.
  let written = -1, writtenAt = 0

  function emit(writer: WritableStreamDefaultWriter<VideoFrame>, timestamp: number) {
    clearTimeout(quiet)
    const next = new VideoFrame(canvas, { timestamp })
    written = timestamp
    inFlight = next
    pending = writtenAt = performance.now()
    // Keep backpressure. A transferred stream may clone instead of consuming the frame.
    // pipeTo waits for the current write even on abort. Allow stop to
    // release the reader if a platform writer never settles.
    emitting = new Promise<void>((resolve, reject) => {
      unblock = resolve
      writer.write(next).then(resolve, reject)
    }).finally(() => {
      emitting = unblock = undefined
      pending = 0
      inFlight?.close()
      inFlight = undefined
      if (!cancel.signal.aborted) quiet = setTimeout(repeat, 500, writer)
    })
    return emitting
  }

  // A window that doesn't change sends no frames, and the recorder counts time
  // from frames alone. Repeat the last picture so still moments keep their length.
  function repeat(writer: WritableStreamDefaultWriter<VideoFrame>) {
    if (cancel.signal.aborted || emitting) return
    // A broken output reaches the pipe through its next write.
    emit(writer, written + Math.round((performance.now() - writtenAt) * 1000)).catch(() => clearTimeout(quiet))
  }

  const run = (readable: FrameStream, writable: Output) => {
    const writer = writable.getWriter()
    const sink = new WritableStream<VideoFrame>({
      async write(frame) {
        try {
          if (emitting) await emitting
          const w = frame.displayWidth, h = frame.displayHeight
          if (!w || !h || cancel.signal.aborted) return
          const factor = Math.min(width / w, height / h)
          const dw = Math.max(1, Math.round(w * factor)), dh = Math.max(1, Math.round(h * factor))
          if (dw !== width || dh !== height) {
            ctx.fillStyle = letterbox
            ctx.fillRect(0, 0, width, height)
          }
          ctx.drawImage(frame, Math.floor((width - dw) / 2), Math.floor((height - dh) / 2), dw, dh)
          await emit(writer, Math.max(frame.timestamp, written + 1))
        } finally {
          frame.close()
        }
      },
    })
    return readable.pipeTo(sink, { signal: cancel.signal }).finally(() => {
      clearTimeout(quiet)
      writer.releaseLock()
    })
  }

  return {
    run,
    stalled: () => inFlight !== undefined && performance.now() - pending > 6000,
    resumeAfterDialog() { if (inFlight) pending = performance.now() },
    stop() {
      cancel.abort()
      clearTimeout(quiet)
      unblock?.()
      inFlight?.close()
      inFlight = undefined
      canvas.width = canvas.height = 0
    },
  }
}

function scaleWorker(create: typeof frameScaler, width: number, height: number, letterbox: string) {
  if (typeof ReadableStream === "undefined" || typeof WritableStream === "undefined") {
    self.postMessage("unsupported")
    return
  }
  const scaler = create(width, height, letterbox)
  self.onmessageerror = () => self.postMessage("failed")
  self.onmessage = ({ data }: MessageEvent<"ask" | { readable: FrameStream, writable: Output }>) => {
    // Let the window time out a missing answer. A modal dialog can temporarily
    // block a transferred write without the scaler itself having failed.
    if (data === "ask") {
      if (!scaler.stalled()) self.postMessage("alive")
      return
    }
    scaler.run(data.readable, data.writable).then(
      () => self.postMessage("ended"),
      () => self.postMessage("failed"),
    ).finally(() => {
      scaler.stop()
    })
  }
  self.postMessage("ready")
}

export function scalerScript(width: number, height: number, letterbox: string) {
  return `(${scaleWorker.toString()})(${frameScaler.toString()},${width},${height},${JSON.stringify(letterbox)})`
}
