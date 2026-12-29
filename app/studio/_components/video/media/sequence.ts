import { MixError } from "../../../../../lib/desktop/video/error.ts"
import { cancellable } from "./decodeAudio.ts"
import type { Interval } from "../../../../../lib/desktop/video/timeline.ts"
import { originals, proxyTime } from "./originals.ts"
import { readSequenceIndex } from "./sequenceIndex.ts"

export type Sequence = {
  /** Serial calls only. Borrowed until the next request or close(). */
  frameAt(ms: number): Promise<VideoFrame>
  close(): void
}

async function decoderConfig(config: VideoDecoderConfig, signal: AbortSignal) {
  // Probe this stream's actual profile, description and dimensions. Auto is
  // also the fallback on devices that reject an explicit hardware preference.
  for (const hardwareAcceleration of ["prefer-hardware", "no-preference"] as const) {
    signal.throwIfAborted()
    const candidate = { ...config, hardwareAcceleration }
    try {
      const result = await cancellable(VideoDecoder.isConfigSupported(candidate), signal)
      if (result.supported) return candidate
    } catch {
      signal.throwIfAborted()
    }
  }
  throw new MixError("sequence_codec")
}

export async function openSequence(file: File, signal: AbortSignal, parts: readonly Interval[] | undefined = originals(file)): Promise<Sequence> {
  signal.throwIfAborted()
  if (typeof VideoDecoder === "undefined" || typeof EncodedVideoChunk === "undefined") throw new MixError("sequence_codec")
  const { config, samples, display, end } = await readSequenceIndex(file, signal)
  const preferred = await decoderConfig(config, signal)
  signal.throwIfAborted()

  // Use actual PTS ordering: High profile can also be emitted without B pictures.
  const reordered = display.some((sample, index) => sample.index !== index)
  const inputLimit = reordered ? 4 : 2
  const initialWindow = reordered ? 6 : 2
  const maxWindow = reordered ? 24 : 12
  let window = initialWindow
  let decoder: VideoDecoder | undefined
  let next = 0, pending = 0, wanted = -1, lastOutput = -1
  let flushing = false, drained = false, busy = false, closed = false
  let failure: Error | undefined
  let wake: (() => void) | undefined
  const frames: VideoFrame[] = []
  const lifetime = new AbortController()
  let cache = new ArrayBuffer(0), base = 0

  function release() {
    const active = decoder
    decoder = undefined
    if (active && active.state !== "closed") active.close()
    for (const frame of frames) frame.close()
    frames.length = 0
    wake?.()
  }
  function close() {
    if (closed) return
    closed = true
    signal.removeEventListener("abort", close)
    lifetime.abort(signal.reason)
    release()
    cache = new ArrayBuffer(0)
  }
  signal.addEventListener("abort", close, { once: true })

  function check() {
    signal.throwIfAborted()
    if (closed) throw new MixError("sequence_closed")
    if (failure) throw failure
  }

  function start(index: number, options: VideoDecoderConfig) {
    release()
    window = initialWindow
    next = index
    pending = 0
    lastOutput = -1
    failure = undefined
    flushing = drained = false
    const active = new VideoDecoder({
      output(frame) {
        if (active !== decoder || closed) { frame.close(); return }
        pending--
        const pts = frame.timestamp
        if (pts <= lastOutput || frame.displayWidth !== config.codedWidth || frame.displayHeight !== config.codedHeight ||
          pending < 0 || frames.length >= maxWindow) failure = new MixError("sequence_output")
        lastOutput = pts
        if (failure || pts < wanted) frame.close()
        else frames.push(frame)
        wake?.()
      },
      error(e) {
        if (active === decoder) { failure = e; wake?.() }
      },
    })
    decoder = active
    active.ondequeue = () => { if (active === decoder) wake?.() }
    active.configure(options)
  }

  async function submit(active: VideoDecoder) {
    const sample = samples[next]
    const { offset, size, key, pts, duration } = sample
    if (offset < base || offset + size > base + cache.byteLength) {
      // Read ahead over interleaved audio without retaining a whole movie.
      base = offset
      cache = await cancellable(file.slice(base, base + Math.max(size, 512 * 1024)).arrayBuffer(), lifetime.signal)
      check()
    }
    const data = new Uint8Array(cache, offset - base, size)
    active.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp: pts, duration, data }))
    next++
    pending++
  }

  function flush(active: VideoDecoder) {
    flushing = true
    void active.flush().then(() => {
      if (decoder === active) { drained = true; wake?.() }
    }, e => {
      if (decoder === active) { failure = e; wake?.() }
    })
  }

  async function read(index: number, options: VideoDecoderConfig) {
    const rewind = wanted < (frames[0]?.timestamp ?? lastOutput)
    if (!decoder || rewind || index > next + 4) {
      let key = index
      while (key > 0 && !samples[key].key) key--
      if (!decoder || rewind || key > next + 4) start(key, options)
    }
    const active = decoder!
    while (frames.length && frames[0].timestamp < wanted) frames.shift()!.close()
    let deadline = performance.now() + 10_000
    let progress = lastOutput
    for (;;) {
      check()
      if (frames.length && frames[0].timestamp !== wanted) throw new MixError("sequence_pts")
      // Limit queued inputs independently of decoded surfaces. Some decoders
      // need extra packets for B pictures before the first output can arrive.
      if (next < samples.length && active.decodeQueueSize < inputLimit && pending + frames.length < window) {
        await submit(active)
        continue
      }
      if (next === samples.length && !flushing) flush(active)
      if (frames.length) {
        // Keep enough packets for the decoder's internal delay, but shrink the
        // read-ahead again when a transient stall leaves extra surfaces ready.
        if (frames.length > initialWindow) window = Math.max(initialWindow, pending + initialWindow)
        return frames[0]
      }
      if (drained) throw new MixError("sequence_missing")
      if (progress !== lastOutput) {
        deadline = performance.now() + 10_000
        progress = lastOutput
      }
      const left = deadline - performance.now()
      if (left <= 0) throw new MixError("sequence_timeout")
      const grow = !flushing && pending >= window && window < maxWindow
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          if (grow) window = Math.min(maxWindow, window * 2)
          wake?.()
        }, grow ? Math.min(left, 16) : left)
        wake = () => { clearTimeout(timer); wake = undefined; resolve() }
      })
    }
  }

  let options: VideoDecoderConfig = preferred
  async function frameAt(ms: number) {
    signal.throwIfAborted()
    if (closed || busy) throw new MixError("sequence_state")
    const target = Math.round(proxyTime(parts, ms) * 1000)
    if (!Number.isFinite(ms) || ms < 0 || target >= end) throw new MixError("sequence_time")
    let lo = 0, hi = display.length
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1
      if (display[mid].pts <= target) lo = mid
      else hi = mid
    }
    const sample = display[lo]
    if (wanted === sample.pts && !failure && frames[0]?.timestamp === wanted) return frames[0]
    wanted = sample.pts
    busy = true
    try {
      try {
        return await read(sample.index, options)
      } catch (e) {
        signal.throwIfAborted()
        if (closed || options.hardwareAcceleration !== "prefer-hardware") throw e
        // A successful capability query does not guarantee a free hardware session.
        release()
        options = { ...config, hardwareAcceleration: "no-preference" }
        return await read(sample.index, options)
      }
    } catch (e) {
      close()
      throw e
    } finally {
      busy = false
    }
  }
  return { frameAt, close }
}
