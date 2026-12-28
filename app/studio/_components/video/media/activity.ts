import type { Interval } from "../../../../../lib/desktop/video/timeline.ts"

export const maxClipSeconds = 300

const failure = {
  format: "Choose an MP4 file.",
  duration: "The recording must be no more than 5 minutes long.",
  decode: "This recording could not be played on this device.",
  timeout: "The recording took too long to open.",
}

export class ClipMediaError extends Error {
  readonly code: keyof typeof failure
  constructor(code: keyof typeof failure) {
    super(failure[code])
    this.name = "ClipMediaError"
    this.code = code
  }
}

// File.type can be empty, guessed from the extension or identical for MOV and MP4.
// Check a major or compatible video brand, then let the browser validate the streams.
export function hasMp4Header(header: Uint8Array): boolean {
  if (header.length < 16 || String.fromCharCode(...header.subarray(4, 8)) !== "ftyp") return false
  const size = new DataView(header.buffer, header.byteOffset, header.byteLength).getUint32(0)
  if (size < 16 || size % 4 !== 0) return false
  for (let i = 8; i + 4 <= Math.min(size, header.length); i += 4) {
    if (i === 12) continue // minor version
    const brand = String.fromCharCode(...header.subarray(i, i + 4))
    if (/^(isom|iso[2-9]|mp4[12]|avc1|M4V |MSNV|dash|cmfc|cmfs)$/u.test(brand)) return true
  }
  return false
}

export function checkClipMetadata(duration: number, width: number, height: number) {
  if (!Number.isFinite(duration) || duration <= 0 || duration > maxClipSeconds) throw new ClipMediaError("duration")
  if (!(width > 0 && height > 0)) throw new ClipMediaError("decode")
}

// Reject both sustained sound above -42 dBFS and very short peaks above -26 dBFS.
// Never downmix the channels: a reaction on one channel must protect the interval.
export function isQuiet(channels: Float32Array[], first: number, last: number): boolean {
  if (!channels.length || last <= first || first < 0) return false
  for (const channel of channels) {
    if (last > channel.length) return false
    let energy = 0
    for (let i = first; i < last; i++) {
      if (Math.abs(channel[i]) > 0.05) return false
      energy += channel[i] ** 2
    }
    if (!(energy / (last - first) < 0.008 ** 2)) return false
  }
  return true
}

// Comparing RGB rather than a single mean catches small moving objects on a
// static game board. Ignore the alpha channel and small compression differences.
export function isStill(a: Uint8ClampedArray, b: Uint8ClampedArray, silentRecording = false): boolean {
  if (!a.length || a.length !== b.length) return false
  // In a silent screen capture a moving pointer may be the only sign of activity.
  const limit = a.length / 4 * (silentRecording ? 0.0005 : 0.004)
  let changed = 0
  for (let i = 0; i < a.length; i += 4) {
    const delta = Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2])
    if (delta > 36 && ++changed > limit) return false
  }
  return true
}

export function pauseCandidates(quietAndStill: boolean[], secondsPerSample: number, silentRecording = false): Interval[] {
  const staticClip = quietAndStill.every(Boolean)
  if (staticClip && !silentRecording) return []
  const candidates: Interval[] = []
  let first = 0
  for (let i = 0; i <= quietAndStill.length; i++) {
    if (quietAndStill[i]) continue
    // Keep reading time around both ends of a still screen. A wholly static
    // recording retains at least three seconds even before the montage margins.
    const keep = silentRecording ? (staticClip ? 1.5 : 1) : 0
    const start = first * secondsPerSample + keep
    const end = i * secondsPerSample - keep
    if (end - start >= 1) candidates.push({ startMs: Math.round(start * 1000), endMs: Math.round(end * 1000) })
    first = i + 1
  }
  return candidates
}
