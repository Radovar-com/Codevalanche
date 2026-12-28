import { filmColors } from "../../../../lib/desktop/video/demoMotion.ts"
import { MixError } from "../../../../lib/desktop/video/error.ts"
import { duration, type Montage, type MixVariant } from "../../../../lib/desktop/video/model.ts"
import { locate } from "../../../../lib/desktop/video/renderPlan.ts"
import { geometry } from "../../../../lib/desktop/video/geometry.ts"
export { localTime, locate } from "../../../../lib/desktop/video/renderPlan.ts"
export { size } from "../../../../lib/desktop/video/geometry.ts"
import type { Caption } from "../../../../lib/desktop/video/captions.ts"
import type { DemoStyle } from "../../../../lib/desktop/video/demoMotion.ts"
import { paintDemo } from "./demoPaint.ts"
import { paintWords } from "./wordPaint.ts"

export function clock(ms: number) {
  return [Math.floor(ms / 60000), Math.floor(ms / 1000) % 60].map(n => String(n).padStart(2, "0")).join(":") +
    "." + Math.floor(ms / 100) % 10
}

// Keep a single position for the cue even while the magnifier moves or fades.
// Clicks use source time. Captions use the mounted timeline after cutting.
function preferUpperCaption(demo: DemoStyle, cue: Caption, offset: number) {
  let upper = 0, lower = 0
  for (const click of demo.clicks) {
    const from = Math.max(cue.startMs + offset, click.timeMs)
    const until = Math.min(cue.endMs + offset, click.timeMs + 1650, click.untilMs ?? Infinity)
    if (until <= from) continue
    // Two lines plus the lens radius cover about a quarter of the frame
    // on either side of the upper (21%) and lower (80%) caption centers.
    const exposure = (center: number) => (until - from) * Math.max(0, .25 - Math.abs(click.y - center))
    upper += exposure(.21)
    lower += exposure(.80)
  }
  return lower > upper
}

export function draw(canvas: HTMLCanvasElement | OffscreenCanvas, video: HTMLVideoElement | VideoFrame, variant: MixVariant, caption?: Caption,
  atMs?: number, demo?: DemoStyle, sourceMs?: number, composite?:(ctx:CanvasRenderingContext2D|OffscreenCanvasRenderingContext2D)=>void) {
  const sw = "videoWidth" in video ? video.videoWidth : video.displayWidth
  const sh = "videoHeight" in video ? video.videoHeight : video.displayHeight
  if (!sw || ("readyState" in video && video.readyState < 2)) return
  // Narrow the surface before overload resolution. Both paths request 2D only.
  const ctx = "transferToImageBitmap" in canvas
    ? canvas.getContext("2d", { alpha: false })
    : canvas.getContext("2d", { alpha: false })
  if (!ctx) throw new MixError("canvas")
  const { width, height } = canvas
  if (demo) {
    const source = sourceMs ?? Math.round("currentTime" in video ? video.currentTime * 1000 : video.timestamp / 1000)
    ctx.save()
    try {
      paintDemo(ctx, video, variant, demo, source, atMs ?? source)
    } finally {
      ctx.restore()
    }
  } else {
    const { x, y, w, h } = geometry(sw, sh, width, height, variant)
    if (variant.mode === "fit" && (x > 0.01 || y > 0.01)) {
      const f = Math.max(width / sw, height / sh) * 1.16
      ctx.save()
      ctx.filter = "blur(" + Math.round(Math.max(width, height) * 0.024) + "px) brightness(68%)"
      ctx.drawImage(video, (width - sw * f) / 2, (height - sh * f) / 2, sw * f, sh * f)
      ctx.restore()
    }
    ctx.drawImage(video, x, y, w, h)
  }
  composite?.(ctx)
  if (caption?.words?.length) {
    const time = atMs ?? caption.startMs
    const upper = width > height && variant.mode === "fit" && !!demo?.zoom &&
      preferUpperCaption(demo, caption, (sourceMs ?? time) - time)
    paintWords(ctx, caption.words, time, upper, demo?.preset)
    return
  }
  if (caption) {
    ctx.save()
    let font = height / 30
    const lines: string[] = []
    let line = ""
    ctx.font = "700 " + font + "px Arial"
    for (const word of caption.text.split(/\s+/u)) {
      const next = line ? line + " " + word : word
      if (line && ctx.measureText(next).width > width * .88) { lines.push(line); line = word }
      else line = next
    }
    if (line) lines.push(line)
    font = Math.min(font, height * .38 / (1.2 * lines.length))
    ctx.font = "700 " + font + "px Arial"
    ctx.textAlign = "center"; ctx.lineJoin = "round"
    ctx.fillStyle = "white"; ctx.strokeStyle = filmColors.outline; ctx.lineWidth = font * .15
    lines.forEach((text, i) => {
      const base = height * .86 - (lines.length - 1 - i) * font * 1.2
      ctx.strokeText(text, width / 2, base, width * .88)
      ctx.fillText(text, width / 2, base, width * .88)
    })
    ctx.restore()
  }
}
// Real-time recording supplies only the montage clock. Resolve clicks in the original file.
draw.sourceTime = (m: Montage, atMs: number) => locate(m, atMs).sourceMs

// A discontinuity must seek before unmuting. Playback and browser proof use the same cuts.
export function seek(video: HTMLVideoElement, sourceMs: number, signal: AbortSignal) {
  signal.throwIfAborted()
  const seconds = sourceMs / 1000
  if (video.readyState >= 2 && !video.seeking && Math.abs(video.currentTime - seconds) < 0.0005) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const clean = () => {
      clearTimeout(timer)
      video.removeEventListener("seeked", ready)
      video.removeEventListener("loadeddata", loaded)
      video.removeEventListener("error", fail)
      signal.removeEventListener("abort", fail)
    }
    const ready = () => { clean(); resolve() }
    const loaded = () => {
      if (video.seeking) return
      if (Math.abs(video.currentTime - seconds) < 0.0005) ready()
      else video.currentTime = seconds
    }
    const fail = () => { clean(); reject(signal.reason ?? new MixError("seek")) }
    const timer = setTimeout(fail, 10000)
    video.addEventListener("seeked", ready)
    video.addEventListener("error", fail)
    signal.addEventListener("abort", fail, { once: true })
    if (video.readyState < 2) video.addEventListener("loadeddata", loaded)
    else video.currentTime = seconds
  })
}
export async function playSequence(video: HTMLVideoElement, montage: Montage, start: number, signal: AbortSignal,
  onFrame: (ms: number) => void, onReady?: (active: boolean) => void) {
  const entry = locate(montage, start >= duration(montage) - 1 ? 0 : start)
  let offset = entry.offset
  try {
    for (let i = entry.index; i < montage.segments.length; i++) {
      const segment = montage.segments[i]
      await seek(video, i === entry.index ? entry.sourceMs : segment.startMs, signal)
      signal.throwIfAborted()
      onFrame(offset + Math.max(0, Math.round(video.currentTime * 1000) - segment.startMs))
      await video.play()
      signal.throwIfAborted()
      onReady?.(true)
      await new Promise<void>((resolve, reject) => {
        let id = 0, last = performance.now(), old = video.currentTime
        const clear = () => { cancelAnimationFrame(id); signal.removeEventListener("abort", fail) }
        const fail = () => { clear(); reject(signal.reason ?? new MixError("playback")) }
        const tick = () => {
          if (video.currentTime !== old) { last = performance.now(); old = video.currentTime }
          const t = Math.round(video.currentTime * 1000)
          if (video.error || performance.now() - last > 10000) { fail(); return }
          if (video.ended || t >= segment.endMs) { clear(); resolve(); return }
          onFrame(offset + Math.max(0, t - segment.startMs))
          id = requestAnimationFrame(tick)
        }
        signal.addEventListener("abort", fail, { once: true })
        tick()
      })
      video.pause()
      onReady?.(false)
      offset += segment.endMs - segment.startMs
    }
    onFrame(duration(montage))
  } finally { if (!signal.aborted) video.pause() }
}
