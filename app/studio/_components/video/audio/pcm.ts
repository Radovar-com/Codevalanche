import { MixError } from "../../../../../lib/desktop/video/error.ts"
import type { VoiceSource } from "../../../../../lib/desktop/video/voiceStudio.ts"
import { cancellable } from "../media/decodeAudio.ts"
import { readAacIndex } from "../media/sequenceIndex.ts"

/** Frames mixed at a time: 47 AAC packets, about a second. */
export const pcmBlock = 47 * 1024
const rate = 48_000
// Packets decoded before the wanted one, so that its overlap with the previous packet is right.
const warmUp = 2
const readAhead = 24
const maxEncoded = 16 * 1024 * 1024

export type PcmSource = Omit<VoiceSource, "write"> & {
  /** Serial calls only. Past the end of the source the samples are silent. */
  read(from: number, count: number): Promise<Float32Array[]>
  close(): void
}

export function wholePcm(channels: Float32Array[]): PcmSource {
  return { length: channels[0].length, sampleRate: rate, numberOfChannels: channels.length, close() {},
    async read(from, count) {
      return channels.map(data => {
        const part = data.subarray(from, from + count)
        if (part.length === count) return part
        const padded = new Float32Array(count)
        padded.set(part)
        return padded
      })
    } }
}

async function packetBytes(file: Blob, packets: { offset: number, size: number }[], signal: AbortSignal) {
  const runs: { start: number, end: number }[] = []
  let total = 0
  for (const { offset, size } of packets) {
    total += size
    const last = runs.at(-1)
    if (last?.end === offset) last.end += size
    else runs.push({ start: offset, end: offset + size })
  }
  if (total > maxEncoded) throw new MixError("audio_size")
  const bytes = new Uint8Array(await cancellable(new Blob(runs.map(r => file.slice(r.start, r.end))).arrayBuffer(), signal))
  if (bytes.length !== total) throw new MixError("audio_read")
  return bytes
}

/** Decode an AAC track as it is needed. Holds the compressed packets and about a second of PCM. */
export async function aacPcm(file: File, signal: AbortSignal): Promise<PcmSource> {
  if (typeof AudioDecoder === "undefined") throw new MixError("audio_format")
  return packetPcm(file, await readAacIndex(file, signal), signal)
}

export async function packetPcm(file: Blob, index: Awaited<ReturnType<typeof readAacIndex>>, signal: AbortSignal): Promise<PcmSource> {
  const { config, packets, skip, packetFrames, length } = index
  const { supported } = await cancellable(AudioDecoder.isConfigSupported(config), signal)
  if (!supported) throw new MixError("audio_format")
  const bytes = await packetBytes(file, packets, signal)
  const starts: number[] = []
  packets.reduce((at, { size }) => { starts.push(at); return at + size }, 0)
  const { numberOfChannels } = config
  const stamp = (index: number) => Math.round(index * packetFrames * 1e6 / rate)
  // Decoded packets by index, always a contiguous run.
  const decoded = new Map<number, Float32Array[]>()
  let decoder: AudioDecoder | undefined
  let next = 0, received = 0, keep = 0
  let failure: unknown
  let wake: (() => void) | undefined

  function close() {
    signal.removeEventListener("abort", close)
    const active = decoder
    decoder = undefined
    if (active && active.state !== "closed") active.close()
    decoded.clear()
    wake?.()
  }
  signal.addEventListener("abort", close, { once: true })

  function start(packet: number) {
    if (decoder && decoder.state !== "closed") decoder.close()
    decoded.clear()
    failure = undefined
    next = received = Math.max(0, packet - warmUp)
    const active = new AudioDecoder({
      output(data) {
        try {
          if (active !== decoder || failure) return
          if (data.numberOfFrames !== packetFrames || data.sampleRate !== rate || data.numberOfChannels !== numberOfChannels ||
            Math.abs(data.timestamp - stamp(received)) > 1000) throw new MixError("audio_format")
          if (received >= keep) decoded.set(received, Array.from({ length: numberOfChannels }, (_, planeIndex) => {
            const plane = new Float32Array(packetFrames)
            data.copyTo(plane, { planeIndex, format: "f32-planar" })
            return plane
          }))
          received++
        } catch (error) {
          failure = error
        } finally {
          data.close()
          wake?.()
        }
      },
      error(error) {
        if (active === decoder) { failure ??= error; wake?.() }
      },
    })
    decoder = active
    active.configure(config)
  }

  async function need(first: number, last: number) {
    for (const index of decoded.keys()) if (index < first) decoded.delete(index)
    keep = first
    const held = decoded.keys().next().value ?? received
    if (!decoder || held > first || first > next + readAhead) start(first)
    let flushing = false
    while (received <= last) {
      signal.throwIfAborted()
      if (failure) throw failure
      const active = decoder
      if (!active) throw new MixError("audio_format")
      if (next < Math.min(packets.length, last + 1 + readAhead)) {
        active.decode(new EncodedAudioChunk({ type: "key", timestamp: stamp(next), duration: stamp(next + 1) - stamp(next),
          data: bytes.subarray(starts[next], starts[next] + packets[next].size) }))
        next++
        continue
      }
      if (next === packets.length && !flushing) {
        flushing = true
        void active.flush().catch(error => { if (active === decoder) { failure ??= error; wake?.() } })
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      await new Promise<void>((resolve, reject) => {
        timer = setTimeout(() => reject(new MixError("audio_timeout")), 10_000)
        wake = resolve
      }).finally(() => { clearTimeout(timer); wake = undefined })
    }
    if (failure) throw failure
  }

  return { length, sampleRate: rate, numberOfChannels, close,
    async read(from, count) {
      signal.throwIfAborted()
      const output = Array.from({ length: numberOfChannels }, () => new Float32Array(count))
      const start = Math.max(0, from), end = Math.min(length, from + count)
      if (start >= end) return output
      const first = Math.floor((start + skip) / packetFrames), last = Math.floor((end - 1 + skip) / packetFrames)
      await need(first, last)
      for (let index = first; index <= last; index++) {
        const planes = decoded.get(index)
        if (!planes) throw new MixError("audio_format")
        const at = index * packetFrames - skip
        const a = Math.max(start, at), b = Math.min(end, at + packetFrames)
        output.forEach((data, c) => data.set(planes[c].subarray(a - at, b - at), a - from))
      }
      return output
    } }
}
