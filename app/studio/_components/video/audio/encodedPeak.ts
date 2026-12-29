import type { prepareAudio } from "../encode.ts"
import { MixError } from "../../../../../lib/desktop/video/error.ts"
import { packetPcm, pcmBlock } from "./pcm.ts"

type Encoded = Awaited<ReturnType<typeof prepareAudio>>["encoded"]

// Decode the actual AAC payload in bounded blocks. Ignore encoder delay and
// padding in exactly the same way as the edit list in the final MP4.
export async function encodedPeak(audio: Encoded, length: number, signal: AbortSignal) {
  const { channels, asc, samples, skip } = audio
  const config = { codec: "mp4a.40.2", sampleRate: 48_000, numberOfChannels: channels, description: asc.slice() }
  // Platforms with no AAC WebCodecs decoder retain the existing PCM limiter.
  if (typeof AudioDecoder === "undefined" || !(await AudioDecoder.isConfigSupported(config)).supported) return 0
  signal.throwIfAborted()
  const { entries, parts } = samples.finish()
  let offset = 0
  const packets = entries.map(({ size }) => {
    const packet = { offset, size }
    offset += size
    return packet
  })
  const pcm = await packetPcm(new Blob(parts), { config, packets, skip, packetFrames: 1024, length }, signal)
  try {
    let peak = 0
    for (let at = 0; at < length; at += pcmBlock) {
      const channels = await pcm.read(at, Math.min(pcmBlock, length - at))
      for (const data of channels) {
        for (let i = 0; i < data.length; i++) peak = Math.max(peak, Math.abs(data[i]))
      }
    }
    if (!Number.isFinite(peak)) throw new MixError("offline_audio")
    return peak
  } finally { pcm.close() }
}
