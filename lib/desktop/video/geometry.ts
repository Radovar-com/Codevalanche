import type { MixVariant } from "./timeline.ts"

export function size(v: MixVariant) {
  return v.platform === "youtube" ? { width: 1920, height: 1080 } : { width: 1080, height: 1920 }
}
export function geometry(sw: number, sh: number, width: number, height: number, variant: MixVariant) {
  const scale = variant.mode === "fill" ? Math.max(width / sw, height / sh) : Math.min(width / sw, height / sh)
  const w = sw * scale, h = sh * scale, p = variant.mode === "fill" ? variant.position : 0.5
  return { x: (width - w) * p, y: (height - h) * p, w, h }
}
