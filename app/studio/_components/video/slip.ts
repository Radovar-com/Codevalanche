import type { MixHistory, Montage } from "../../../../lib/desktop/video/model.ts"
import type { Segment } from "../../../../lib/desktop/video/timeline.ts"
import { mountedCaptions } from "../../../../lib/desktop/video/captions.ts"
import { MixError } from "../../../../lib/desktop/video/error.ts"
import { layers, place } from "./layerState.ts"

// Original assemblies use a 30 fps proxy and integer milliseconds. Compute
// adjacent boundaries on that grid rather than accumulating 33 ms errors.
export function shiftedSegment(m: Montage, bounds: Segment, frames: number) {
  const part = m.segments.find(p => p.id === bounds.id)
  if (!part || !Number.isSafeInteger(frames) || !frames) return
  const origin = Number(part.id.slice(1))
  const grid = Math.round((part.startMs - origin) * 30 / 1000)
  // At 30 fps the next frame is not visible at 33 ms, only at 33.333... ms.
  const ms = (n: number) => Math.ceil(n * 1000 / 30)
  const delta = ms(grid + frames) - ms(grid)
  const startMs = part.startMs + delta, endMs = part.endMs + delta
  // Segment ids reserve the original start even after the next piece was trimmed.
  if (startMs < Math.max(origin, bounds.startMs) || endMs > bounds.endMs ||
      m.segments.some(p => p !== part && p.startMs > part.startMs && Number(p.id.slice(1)) < endMs)) return
  return { ...part, startMs, endMs }
}

export function slip(h: MixHistory, bounds: Segment, frames: number, label: string) {
  const shifted = shiftedSegment(h.present, bounds, frames)
  if (!shifted) throw new MixError("invalid_video_edit")
  const segments = h.present.segments.map(p => p.id === bounds.id ? shifted : p)
  const montage = { ...h.present, segments }
  if (montage.captions?.length) mountedCaptions(montage)
  return place(h, layers(h.present), label, montage)
}
