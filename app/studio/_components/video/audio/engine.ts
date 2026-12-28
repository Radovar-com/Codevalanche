import { MixError } from "../../../../../lib/desktop/video/error.ts"
import type { Interval, MixSound, Montage } from "../../../../../lib/desktop/video/model.ts"
import { effectiveSound, maxSourceBytes as maxBytes } from "../../../../../lib/desktop/video/renderPlan.ts"
import { isQuiet, maxClipSeconds as maxSeconds } from "../media/activity.ts"
import { cancellable, decodeAudio } from "../media/decodeAudio.ts"
import { pcmBlock, type PcmSource } from "./pcm.ts"

const targetPeak = 10 ** (-1 / 20)

// Avoid expanding a long compressed recording into PCM just to reject it.
// Some containers have no reliable media-element duration. Check decoded frames too.
async function checkDuration(file: File, signal: AbortSignal) {
  const media = document.createElement("audio")
  const url = URL.createObjectURL(file)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await cancellable(new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new MixError("audio_timeout")), 12_000)
      media.preload = "metadata"
      media.onloadedmetadata = media.onerror = () => resolve()
      media.src = url
    }), signal)
    if (Number.isFinite(media.duration) && media.duration > maxSeconds) throw new MixError("audio_duration")
    return media.duration
  } finally {
    clearTimeout(timer)
    media.onloadedmetadata = media.onerror = null
    media.removeAttribute("src")
    media.load()
    URL.revokeObjectURL(url)
  }
}

export async function decodeSound(file: File, signal: AbortSignal): Promise<AudioBuffer> {
  signal.throwIfAborted()
  if (!file.size || !/\.(wav|mp3|m4a|mp4|mov|webm|ogg)$/iu.test(file.name)) throw new MixError("audio_format")
  if (file.size > maxBytes) throw new MixError("audio_size")
  const duration = await checkDuration(file, signal)
  signal.throwIfAborted()

  const buffer = await decodeAudio(file, signal, 48_000, duration)
  signal.throwIfAborted()
  if (!buffer.length || buffer.length > maxSeconds * buffer.sampleRate) throw new MixError("audio_duration")
  return buffer
}

function channels(buffer: AudioBuffer) {
  return Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i))
}

function peak(data: Float32Array[], first: number, last: number) {
  let value = 0
  for (const channel of data) {
    for (let i = first; i < last; i++) {
      const sample = Math.abs(channel[i])
      if (sample > value && Number.isFinite(sample)) value = sample
    }
  }
  return value
}

export function levels(buffer: AudioBuffer, bins: number): number[] {
  if (!Number.isSafeInteger(bins) || bins < 1) return []
  const data = channels(buffer)
  return Array.from({ length: bins }, (_, i) => {
    const first = Math.floor(i * buffer.length / bins)
    const last = Math.max(first + 1, Math.floor((i + 1) * buffer.length / bins))
    return Math.min(1, peak(data, first, last))
  })
}

function gainForPeak(value: number): number {
  return value === 0 ? 1 : Math.min(2, targetPeak / value)
}

export function peakGain(buffer: AudioBuffer): number {
  return gainForPeak(peak(channels(buffer), 0, buffer.length))
}

export function silences(buffer: AudioBuffer): Interval[] {
  const data = channels(buffer)
  const ms = Math.floor(buffer.length * 1000 / buffer.sampleRate)
  const ranges: Interval[] = []
  let startMs = 0
  for (let t = 0; t < ms; t += 20) {
    const end = Math.min(t + 20, ms)
    const first = Math.floor(t * buffer.sampleRate / 1000)
    const last = Math.ceil(end * buffer.sampleRate / 1000)
    if (isQuiet(data, first, last)) continue
    if (t - startMs >= 500) ranges.push({ startMs, endMs: t })
    startMs = end
  }
  // An entirely quiet recording must never be offered as a cut.
  if (startMs > 0 && ms - startMs >= 500) ranges.push({ startMs, endMs: ms })
  return ranges
}

// Coalesce splits so an edit that leaves the source continuous is sample-exact.
function runs(m: Montage): Interval[] {
  const ranges: Interval[] = []
  for (const { startMs, endMs } of m.segments) {
    const previous = ranges.at(-1)
    if (previous?.endMs === startMs) previous.endMs = endMs
    else ranges.push({ startMs, endMs })
  }
  return ranges
}

// The cuts, ramps and fades of an edit, independent of where the source PCM lives.
function planPieces(size:number, sampleRate:number, m:Montage, sound:MixSound) {
  const ranges = runs(m)
  const ms = ranges.reduce((sum, s) => sum + s.endMs - s.startMs, 0)
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > maxSeconds * 1000) throw new MixError("audio_duration")
  const frames = (time:number) => Math.round(time * sampleRate / 1000)
  const length = frames(ms)
  const effective = effectiveSound(ms,sound)
  const fadeIn = frames(effective.fadeInMs), fadeOut = frames(effective.fadeOutMs)
  let elapsed=0
  const pieces = ranges.map(({ startMs, endMs }) => {
    const offset=frames(elapsed)
    elapsed+=endMs-startMs
    const end=frames(elapsed)
    const from=frames(startMs), until=Math.min(size,frames(endMs))
    const count=Math.max(0,Math.min(end-offset,until-from))
    const ramp=Math.max(0,Math.min(frames(3),Math.floor((count-1)/2)))
    return {offset,from,count,attack:offset>0||from>0?ramp:0,release:end<length||until<size?ramp:0}
  })
  // Caller supplies zeroed channels. Samples beyond a short audio track stay silent.
  function overlap(start:number,end:number) {
    return pieces.map(piece=>({piece,first:Math.max(0,start-piece.offset),last:Math.min(piece.count,end-piece.offset)}))
      .filter(({first,last})=>first<last)
  }
  // input[c][0] holds source sample `base`. Returns the peak before the overall gain.
  function apply({piece,first,last}:ReturnType<typeof overlap>[number],input:Float32Array[],base:number,start:number,output?:Float32Array[],gain=1) {
    const {offset,from,count,attack,release}=piece
    let highest=0
    for(let i=first;i<last;i++){
      const at=offset+i
      let scale=1
      if(at<fadeIn) scale=at/fadeIn
      if(length-1-at<fadeOut) scale=Math.min(scale,(length-1-at)/fadeOut)
      if(i<attack) scale=Math.min(scale,i/attack)
      if(count-1-i<release) scale=Math.min(scale,(count-1-i)/release)
      for(let c=0;c<input.length;c++){
        const sample=input[c][from+i-base]
        const value=Number.isFinite(sample)?sample*scale:0
        if(output) output[c][at-start]=Math.fround(value)*gain
        else highest=Math.max(highest,Math.abs(value))
      }
    }
    return highest
  }
  return {length,overlap,apply,gainFor:(highest:number)=>Math.min(Math.max(0,sound.gain),2,1/highest)||0}
}

// Build once, then fill either an AudioBuffer or successive AAC packets.
// The worker retains only source PCM and one packet, not a second five-minute mix.
export function planSound(input: Float32Array[], sampleRate:number, m:Montage, sound:MixSound) {
  const size=input[0]?.length
  if (!size || input.length>2 || input.some(data=>data.length!==size)) throw new MixError("audio_layout")
  const {length,overlap,apply,gainFor}=planPieces(size,sampleRate,m,sound)
  const highest=overlap(0,length).reduce((high,part)=>Math.max(high,apply(part,input,0,0)),0)
  const gain=gainFor(highest)
  return { length,highest,sampleRate,numberOfChannels:input.length,
    write(start:number,output:Float32Array[]) {
      for(const part of overlap(start,Math.min(length,start+output[0].length))) apply(part,input,0,start,output,gain)
    } }
}

/** The same edit as planSound, reading the source a stretch at a time: once for the peak, once to fill. */
export async function streamSound(source:PcmSource,m:Montage,sound:MixSound,signal:AbortSignal) {
  const {length,overlap,apply,gainFor}=planPieces(source.length,source.sampleRate,m,sound)
  let highest=0
  for(let at=0;at<length;at+=pcmBlock) for(const part of overlap(at,Math.min(length,at+pcmBlock))) {
    signal.throwIfAborted()
    const base=part.piece.from+part.first
    highest=Math.max(highest,apply(part,await source.read(base,part.last-part.first),base,at))
  }
  const gain=gainFor(highest)
  return async (start:number,output:Float32Array[])=>{
    for(const part of overlap(start,Math.min(length,start+output[0].length))) {
      const base=part.piece.from+part.first
      apply(part,await source.read(base,part.last-part.first),base,start,output,gain)
    }
  }
}

export function mountedPeakGain(buffer:AudioBuffer,m:Montage,sound:MixSound):number {
  return gainForPeak(planSound(channels(buffer),buffer.sampleRate,m,sound).highest)
}

export function mixSound(buffer:AudioBuffer,m:Montage,sound:MixSound):AudioBuffer {
  const plan=planSound(channels(buffer),buffer.sampleRate,m,sound)
  const result=new AudioBuffer({numberOfChannels:plan.numberOfChannels,sampleRate:plan.sampleRate,length:plan.length})
  plan.write(0,channels(result))
  return result
}

/** Interleaved signed 16-bit little-endian PCM. */
export function wav(buffer: AudioBuffer): Blob {
  const data = channels(buffer)
  const stride = 2 * data.length
  const size = buffer.length * stride
  const bytes = new ArrayBuffer(44 + size)
  const view = new DataView(bytes)
  const tag = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i))
  }
  tag(0, "RIFF")
  view.setUint32(4, size + 36, true)
  tag(8, "WAVEfmt ")
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, data.length, true)
  view.setUint32(24, buffer.sampleRate, true)
  view.setUint32(28, buffer.sampleRate * stride, true)
  view.setUint16(32, stride, true)
  view.setUint16(34, 16, true)
  tag(36, "data")
  view.setUint32(40, size, true)
  let offset = 44
  for (let i = 0; i < buffer.length; i++) {
    for (const channel of data) {
      const sample = Math.min(1, Math.max(-1, channel[i]))
      view.setInt16(offset, Math.round(sample * (sample < 0 ? 32768 : 32767)), true)
      offset += 2
    }
  }
  return new Blob([bytes], { type: "audio/wav" })
}
