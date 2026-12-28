import { MixError } from "./error.ts"
import { size } from "./geometry.ts"
import { mountedCaptions, type Caption } from "./captions.ts"
import { duration, type Interval, type Montage, type Segment, type MixSound, type MixVariant } from "./timeline.ts"

// All time in the edit list is in milliseconds. Adapters round to samples or frames only at output.
export const maxSourceBytes = 320 * 1024 * 1024
export const outputFps = 30
export const unity: Readonly<MixSound> = { gain: 1, fadeInMs: 0, fadeOutMs: 0 }

type MixFrame = { segment: Segment, index: number, offset: number, sourceMs: number }
export function locate(m: Montage, at: number): MixFrame {
  let offset = 0
  for (const [index, segment] of m.segments.entries()) {
    const length = segment.endMs - segment.startMs
    if (at < offset + length || index === m.segments.length - 1) {
      return { index, segment, offset, sourceMs: segment.startMs + Math.max(0, Math.min(at - offset, length - 1)) }
    }
    offset += length
  }
  throw new MixError("empty_timeline")
}
export function localTime(m: Montage, sourceMs: number) {
  let offset = 0
  for (const s of m.segments) {
    if (s.startMs <= sourceMs && sourceMs < s.endMs) return offset + sourceMs - s.startMs
    offset += s.endMs - s.startMs
  }
  return null
}

/** Keep the requested values on the original project. Fit both ramps together after a trim. */
export function effectiveSound(ms: number, sound: MixSound = unity): MixSound {
  const fade = (time: number) => Math.min(5000, Math.max(0, Math.trunc(time))) || 0
  const start = fade(sound.fadeInMs), end = fade(sound.fadeOutMs)
  const scale = Math.min(1, ms / (start + end || 1))
  return { gain: sound.gain, fadeInMs: Math.floor(start * scale), fadeOutMs: Math.floor(end * scale) }
}

export function mixGain(m: Montage, t: number) {
  if (!m.sound) return 1
  const ms = duration(m)
  const { gain, fadeInMs, fadeOutMs } = effectiveSound(ms, m.sound)
  return gain * Math.min(1, fadeInMs ? t / fadeInMs : 1, fadeOutMs ? Math.max(0, ms - t) / fadeOutMs : 1)
}

/** Match FilmCraft's cumulative frame rounding. Audio-only projects remain sample based. */
export function firstSubFrame(segments: readonly Interval[]) {
  let atMs=0, previous=0
  for (const [index, segment] of segments.entries()) {
    atMs += segment.endMs - segment.startMs
    // FilmCraft snaps an exact half-frame to the lower frame. Inputs are integer ms.
    const end = Math.floor((atMs * outputFps + 499) / 1000)
    if (end <= previous) return index
    previous = end
  }
  return -1
}

/** The complete native v1 header. Never spread a source, a user object, or raw agent output into it. */
type RenderPlanV1 = {
  width: number, height: number, position: number, mode: MixVariant["mode"],
  volume: number, fadeInMs: number, fadeOutMs: number, segments: Interval[], captions: Caption[]
}
export function renderPlan(m: Montage, v: MixVariant): RenderPlanV1 {
  if (firstSubFrame(m.segments) !== -1) throw new MixError("sub_frame_video_edit")
  const { gain, fadeInMs, fadeOutMs } = effectiveSound(duration(m), m.sound)
  return {
    ...size(v), mode: v.mode, position: v.position, volume: gain, fadeInMs, fadeOutMs,
    segments: m.segments.map(({ startMs, endMs }) => ({ startMs, endMs })),
    captions: mountedCaptions(m),
  }
}
