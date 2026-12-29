import { MixError } from "../../../../lib/desktop/video/error.ts"
import { outputFps as fps } from "../../../../lib/desktop/video/renderPlan.ts"
import type { planSound } from "./audio/engine.ts"
import { pcmBlock } from "./audio/pcm.ts"
import { maxClipSeconds } from "./media/activity.ts"
import { maxMovieBytes, muxMp4, SampleStore } from "./mp4.ts"
import { exportSpool } from "./media/exportSpool.ts"
import { cancellable } from "./media/decodeAudio.ts"

const rate = 48000
const stamp = (index: number) => Math.round(index * 1_000_000 / fps)

function description(bytes: AllowSharedBufferSource) {
  return ArrayBuffer.isView(bytes)
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength).slice()
    : new Uint8Array(bytes).slice()
}

// Bound both queued input and waits for a stalled platform codec. A flush between
// audio packets could introduce another encoder delay, so wait for dequeue instead.
async function waitCodec(encoder: AudioEncoder | VideoEncoder, signal: AbortSignal, flush = false) {
  signal.throwIfAborted()
  let timer: ReturnType<typeof setTimeout> | undefined
  let cancel: () => void = () => {}
  try {
    await new Promise<void>((resolve, reject) => {
      cancel = () => reject(signal.reason)
      signal.addEventListener("abort", cancel, { once: true })
      timer = setTimeout(() => reject(new MixError("codec_timeout")), 20000)
      if (flush) encoder.flush().then(resolve, reject)
      else encoder.ondequeue = () => resolve()
    })
    signal.throwIfAborted()
  } finally {
    clearTimeout(timer)
    signal.removeEventListener("abort", cancel)
    encoder.ondequeue = null
  }
}

export function checkDuration(ms: number) {
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > maxClipSeconds * 1000) throw new MixError("offline_size")
}

/** `load` prepares the next pcmBlock frames when the sound is read a stretch at a time. */
type MixedSound = ReturnType<typeof planSound> & { load?: (start: number) => Promise<void> }

async function encodeAudio(mixed: MixedSound, control: AbortController, limit: { left: number }) {
  const { signal } = control
  const channels = mixed.numberOfChannels
  if (mixed.sampleRate !== rate || channels < 1 || channels > 2) throw new MixError("offline_audio")
  const samples = new SampleStore(limit)
  let skip = 0
  // MPEG-4 AudioSpecificConfig: AAC-LC, frequency index 3, mono or stereo.
  let asc: Uint8Array = new Uint8Array([0x11, 0x80 | (channels << 3)])
  const encoder = new AudioEncoder({
    error: error => control.abort(error),
    output(chunk, metadata) {
      if (signal.aborted) return
      try {
        const config = metadata?.decoderConfig
        if (config && (config.numberOfChannels !== channels || config.sampleRate !== rate)) throw new MixError("aac_config")
        if (config?.description) asc = description(config.description)
        if (!samples.entries.length) skip = Math.max(0, Math.round(-chunk.timestamp * rate / 1_000_000))
        samples.add(chunk, chunk.type === "key", 1024)
      } catch (error) { control.abort(error) }
    },
  })
  try {
    encoder.configure({ codec: "mp4a.40.2", numberOfChannels: channels, sampleRate: rate, bitrate: 128000 })
    for (let i = 0; i < mixed.length; i += 1024) {
      signal.throwIfAborted()
      while (encoder.encodeQueueSize >= 12) await waitCodec(encoder, signal)
      if (i % pcmBlock === 0) await mixed.load?.(i)
      const pcm = new Float32Array(1024 * channels)
      mixed.write(i,Array.from({ length:channels },(_,ch)=>pcm.subarray(ch*1024,(ch+1)*1024)))
      const block = new AudioData({
        data: pcm, format: "f32-planar", numberOfChannels: channels, numberOfFrames: 1024,
        sampleRate: rate, timestamp: Math.round(i * 1_000_000 / rate),
      })
      try { encoder.encode(block) } finally { block.close() }
    }
    await waitCodec(encoder, signal, true)
    if (!asc.length || samples.entries.length * 1024 < mixed.length + skip) throw new MixError("incomplete_aac")
    return { channels, asc, samples, skip }
  } finally {
    if (encoder.state !== "closed") encoder.close()
  }
}

// A retry with a different video codec reuses compressed AAC, never five minutes of PCM.
export async function prepareAudio(mix:MixedSound,signal?:AbortSignal){
  const control=new AbortController()
  const cancel=()=>control.abort(signal?.reason)
  if(signal?.aborted)cancel()
  signal?.addEventListener("abort",cancel,{once:true})
  const limit={left:maxMovieBytes}
  try{
    const encoded=await encodeAudio(mix,control,limit)
    control.signal.throwIfAborted()
    return {encoded,bytes:maxMovieBytes-limit.left}
  }finally{signal?.removeEventListener("abort",cancel)}
}

/** Encode on the project clock, independently of monitor refresh rate. */
export async function encodeMovie({width,height,ms,mixed,prepared,signal,progress,paint,config,offscreen,spoolId,onDisk}: {
  width:number, height:number, ms:number, mixed?:ReturnType<typeof planSound>, signal:AbortSignal, progress:(ms:number)=>void,
  prepared?:Awaited<ReturnType<typeof prepareAudio>>,
  config?:VideoEncoderConfig,offscreen?:boolean,
  spoolId?:string,onDisk?:()=>void,
  paint:(canvas:HTMLCanvasElement|OffscreenCanvas,ms:number,active:AbortSignal)=>void|boolean|Promise<void|boolean>
}): Promise<Blob> {
  signal.throwIfAborted()
  checkDuration(ms)
  const count = Math.ceil(ms * fps / 1000)
  const limit = { left: maxMovieBytes - (prepared?.bytes ?? 0) }
  const control = new AbortController()
  const cancel = () => control.abort(signal.reason)
  const canvas = offscreen ? new OffscreenCanvas(width,height) : Object.assign(document.createElement("canvas"), { width, height })
  let avcC: Uint8Array | undefined
  let encoder: VideoEncoder | undefined
  let retained: VideoFrame | undefined
  const spool=spoolId ? await exportSpool(spoolId,limit) : undefined
  const frames=spool?.frames ?? new SampleStore(limit)
  let published=false
  signal.addEventListener("abort", cancel, { once: true })
  try {
    signal.throwIfAborted()
    // Decode failures propagate to the caller. Only a source known to be silent can omit AAC.
    const audio = prepared?.encoded ?? (mixed ? await encodeAudio(mixed, control, limit) : undefined)
    mixed=undefined
    control.signal.throwIfAborted()
    encoder = new VideoEncoder({
      error: error => control.abort(error),
      output(chunk, metadata) {
        if (control.signal.aborted) return
        try {
          const index = frames.entries.length
          // The muxer has no composition offset table. Reject dropped or reordered frames.
          if (index >= count || chunk.timestamp !== stamp(index)) throw new MixError("offline_frame_order")
          const bytes = metadata?.decoderConfig?.description
          if (bytes) {
            const next = description(bytes)
            if (avcC && (avcC.length !== next.length || next.some((b, i) => b !== avcC?.[i]))) throw new MixError("avc_change")
            avcC = next
          }
          frames.add(chunk, chunk.type === "key", Math.min(3000, ms * 90 - index * 3000))
        } catch (error) { control.abort(error) }
      },
    })
    // The safe fallback forbids B frames. Faster profiles are checked packet by packet.
    encoder.configure(config ?? {
      codec: "avc1.42E028", width, height, framerate: fps, bitrate: 8_000_000,
      latencyMode: "realtime", avc: { format: "avc" },
    })
    for (let index = 0; index < count; index++) {
      if (spool?.pending) await cancellable(spool.pending, control.signal)
      control.signal.throwIfAborted()
      while (encoder.encodeQueueSize >= 2) await waitCodec(encoder, control.signal)
      const at = index * 1000 / fps
      const reuse = await paint(canvas,at,control.signal)
      control.signal.throwIfAborted()
      const timestamp = stamp(index)
      // Reusing a static screen shares the surface rather than reading the canvas again.
      const frame = new VideoFrame(reuse && retained ? retained : canvas, {
        timestamp, duration: Math.min(ms * 1000, stamp(index + 1)) - timestamp,
      })
      retained?.close()
      retained=frame
      encoder.encode(frame, { keyFrame: index % 60 === 0 })
      if (index % 6 === 0) progress(Math.floor(at))
    }
    await waitCodec(encoder, control.signal, true)
    if (!avcC?.length || frames.entries.length !== count || !frames.entries[0].key) throw new MixError("incomplete_avc")
    if(spool) await spool.seal()
    const result = muxMp4({ width, height, avcC, frames, audio })
    if (!result.size || result.size > maxMovieBytes) throw new MixError("offline_size")
    progress(ms)
    signal.throwIfAborted()
    if(spool) onDisk?.()
    published=true
    return result
  } catch (error) {
    throw control.signal.reason ?? error
  } finally {
    signal.removeEventListener("abort", cancel)
    retained?.close()
    if (encoder && encoder.state !== "closed") encoder.close()
    canvas.width = canvas.height = 0
    if(spool && !published) await spool.dispose()
  }
}
