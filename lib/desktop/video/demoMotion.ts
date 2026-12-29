import { geometry } from "./geometry.ts"
import type { Montage, MixVariant } from "./timeline.ts"

type CursorSample = { dt:number,x:number,y:number }
export type DemoClick = { timeMs: number, x: number, y: number, untilMs?: number, path?: CursorSample[] }
export const demoBackdrops = {
  Slate:["#20394b","#141e32","#101622"],
  Lagoon:["#10585d","#113c49","#0b202e"],
  Iris:["#503b86","#2e2f5c","#181830"],
  Ember:["#793542","#4b243a","#241c2a"],
  Moss:["#34574b","#1d3938","#132426"],
  Noir:["#18191d","#101115","#08090b"],
} as const
// Colors painted into the exported film. The Studio theme must not change them.
export const filmColors = {
  letterbox:"#0b1016", outline:"#000", title:"#f4f9ff", halo:"#c8fff1", accent:"#80f5cd", pointer:"#73ffe4",
  words:{ pill:"#ffdb85", tech:"#b6b5ff", safe:"#ffe06e", mono:"#ffffff", karaoke:"#80f5cd" },
  plates:{ pill:"#311e2e", tech:"#17162d", mono:"#101010", dark:"rgba(10, 17, 26, .9)" },
  layerTitle:"#ffffff", layerShadow:"rgba(0, 0, 0, .85)", vignetteCenter:"transparent", vignetteEdge:"rgba(0, 0, 0, .93)",
  tiktokCyan:"#25f4ee", tiktokRed:"#fe2c55", youtubeRed:"#ff0033",
  wordOn:"#09251f", wordOff:"#ffffff",
} as const
export const captionPresets=["Karaoke","Editorial Pill","Tech Bold","TikTok · Reels","Mono"] as const
export type DemoStyle = {
  post?:string, title:string, clicks:DemoClick[], zoom:boolean
  background?:keyof typeof demoBackdrops, preset?:typeof captionPresets[number]
}

// Keep source clicks in history for Undo. In playback, a cut removes the
// corresponding gestures, and a discontinuity ends any ongoing animation.
const visible = new WeakMap<Montage, DemoStyle>()
export function playbackDemo(m: Montage): DemoStyle | undefined {
  if (!m.demo) return
  const cached = visible.get(m)
  if (cached) return cached
  const ranges: { startMs:number, endMs:number }[] = []
  for (const {startMs,endMs} of m.segments) {
    const last = ranges.at(-1)
    if (last && last.endMs === startMs) last.endMs = endMs
    else ranges.push({startMs,endMs})
  }
  const clicks = m.demo.clicks.flatMap(click => {
    const range = ranges.find(r => click.timeMs >= r.startMs && click.timeMs < r.endMs)
    return range ? [{ ...click, untilMs:range.endMs }] : []
  })
  const demo = { ...m.demo, clicks, captionsVisible:!!m.captions?.length }
  visible.set(m, demo)
  return demo
}

const clamp = (n: number) => Math.min(1, Math.max(0, n))
function ease(n: number) {
  const t = clamp(n)
  return t * t * (3 - 2 * t)
}

// An unchanged source frame still needs repainting while the camera is moving.
export function cameraMoving(style: DemoStyle, sourceMs: number, portrait: boolean) {
  return style.clicks.some(point=>{
    const age=sourceMs-point.timeMs
    if(age<0 || sourceMs>=(point.untilMs??Infinity)) return false
    if(age<1650) return true
    return portrait && style.zoom && point.path?.some(move=>age>=move.dt && age<move.dt+360)
  })
}

export function titleOpacity(outputMs: number) {
  return ease(outputMs / 320) * ease((2600 - outputMs) / 550)
}

// Evaluate the source clock directly, including when seeking backwards or reordering pieces.
export function demoMotion(style: DemoStyle, sourceMs: number) {
  const waves: { x: number, y: number, progress: number }[] = []
  let rest = 1, total = 0, cx = 0, cy = 0
  for (const { timeMs, x, y, untilMs } of style.clicks) {
    if (untilMs !== undefined && sourceMs >= untilMs) continue
    const age = sourceMs - timeMs
    if (!(timeMs >= 0 && age >= 0 && age < 1650 && x >= 0 && x <= 1 && y >= 0 && y <= 1)) continue
    if (age < 600) waves.push({ x, y, progress: age / 600 })
    if (!style.zoom) continue
    const amount = ease(age / 340) * ease((1650 - age) / 670)
    // Overlapping clicks hand off the focus smoothly, without multiplying the magnification.
    rest *= 1 - amount
    const weight = amount * Math.exp(-age / 240)
    total += weight
    cx += weight * x
    cy += weight * y
  }
  return { zoom: 1 + .45 * (1 - rest), x: total ? cx / total : .5, y: total ? cy / total : .5, waves }
}

// Portrait keeps the latest clicked area readable between gestures. A cut
// ends the focus. Query the source clock so seeking and Undo give the same view.
export function focusPoint(style: DemoStyle, sourceMs: number) {
  let x=.5, y=.5
  let previous = -Infinity
  let fromX=x, fromY=y
  for (const point of style.clicks) {
    if (point.timeMs > sourceMs || (point.untilMs !== undefined && point.untilMs <= sourceMs)) continue
    const t = ease((point.timeMs-previous)/360)
    fromX += (x-fromX)*t
    fromY += (y-fromY)*t
    x=point.x
    y=point.y
    previous=point.timeMs
    // A trace belongs to its click. Never carry the pointer across an edit.
    for (const move of point.path??[]) {
      const time=point.timeMs+move.dt
      if(time>sourceMs || time>=(point.untilMs??Infinity)) break
      const glide=ease((time-previous)/360)
      fromX+=(x-fromX)*glide
      fromY+=(y-fromY)*glide
      x=move.x
      y=move.y
      previous=time
    }
  }
  const t = ease((sourceMs-previous)/360)
  return {x:fromX+(x-fromX)*t,y:fromY+(y-fromY)*t}
}

export function demoGeometry(width: number, height: number, sw: number, sh: number,
  variant: MixVariant, motion: ReturnType<typeof demoMotion>, intro: number) {
  const unit = Math.min(width, height)
  const pad = unit * .036
  const head = intro * unit * .105
  const w = width - 2 * pad, h = height - 2 * pad - head
  const base = geometry(sw, sh, w, h, variant)
  const original = { x: pad + base.x, y: pad + head + base.y, w: base.w, h: base.h }
  // Fit keeps every edge of the source in view. Only the area under the lens is magnified.
  if (variant.mode === "fit") return { frame: original, image: original }

  const frame = { x: pad, y: pad + head, w, h }
  const z = motion.zoom, pan = ease((z - 1) / .45)
  function axis(origin: number, length: number, extent: number, focus: number) {
    const centered = Math.min(0, Math.max(length - extent * z, length * .5 - focus * extent * z))
    return origin + pan * (centered - origin)
  }
  const image = {
    x: frame.x + axis(base.x, w, base.w, motion.x),
    y: frame.y + axis(base.y, h, base.h, motion.y),
    w: base.w * z, h: base.h * z,
  }
  return { frame, image }
}
