import { MixError } from "./error.ts"
import { demoBackdrops, captionPresets, type DemoStyle } from "./demoMotion.ts"
import { mountedCaptions, readCaptions, type Caption } from "./captions.ts"

/** Half-open intervals in the original file, never offsets into a reordered timeline. */
export type Interval = { startMs: number; endMs: number }
export type Segment = Interval & { id: string }
export type MixPlatform = "tiktok" | "reels" | "shorts" | "youtube"
export type MixVariant = { platform: MixPlatform; mode: "fill" | "fit"; position: number }
export type MixSound = { gain: number; fadeInMs: number; fadeOutMs: number }
export type Montage = { demo?: DemoStyle; segments: Segment[]; variants: MixVariant[]; captions?: Caption[]; sound?: MixSound }
export type MixHistory = {
  sourceDurationMs: number
  /** A new identity on every import or restore. Never sent to a provider or persisted. */
  source: object
  revision: number
  present: Montage
  past: Montage[]
  future: Montage[]
  pastLabels: string[]
  futureLabels: string[]
}
export type Operation =
  | { type: "split"; id: string; atMs: number }
  | ({ type: "trim"; id: string } & Interval)
  | { type: "remove"; id: string }
  | ({ type: "cut" } & Interval)
  | { type: "move"; id: string; toIndex: number }
  | { type: "variant"; variant: MixVariant }
  | { type: "captions"; captions: Caption[] }
  | { type: "demo"; demo: DemoStyle }
  | { type: "sound"; sound: MixSound }

export const maxSegments = 256
export const maxSteps = 100

export function check(ok: unknown, code = "invalid_video_edit"): asserts ok {
  if (!ok) throw new MixError(code)
}

export function exactKeys(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value))
  check(Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)))
}

export function validTime(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && min <= value && value <= max
}

export function interval(startMs: unknown, endMs: unknown, limit: number): Interval {
  check(validTime(startMs, 0, limit - 1) && validTime(endMs, startMs + 1, limit))
  return { startMs, endMs }
}

export function readDemo(value: unknown, limit: number): DemoStyle {
  check(value && typeof value === "object")
  exactKeys(value, ["title", "clicks", "zoom", ...["post","background","preset"].filter(k=>Object.hasOwn(value,k))])
  const { title, clicks, zoom, post, background, preset } = value
  check(background===undefined || (typeof background==="string" && Object.hasOwn(demoBackdrops,background)))
  check(preset===undefined || captionPresets.some(name=>name===preset))
  check(post === undefined || (typeof post === "string" && post.length <= 1800))
  check(typeof title === "string" && title.length <= 120 && !/[\p{Cc}\p{Cs}]/u.test(title))
  check(typeof zoom === "boolean" && Array.isArray(clicks) && clicks.length <= 3000)
  let samples=0
  return { title, zoom, ...(typeof post === "string" ? {post} : {}),
    ...(background ? {background:background as DemoStyle["background"]}:{}),
    ...(preset ? {preset:preset as DemoStyle["preset"]}:{}),
    clicks: clicks.map((point,index) => {
    exactKeys(point, ["timeMs", "x", "y", ...(point && Object.hasOwn(point,"path")?["path"]:[])])
    const { timeMs, x, y } = point
    check(validTime(timeMs, 0, limit))
    check(typeof x === "number" && x >= 0 && x <= 1 && typeof y === "number" && y >= 0 && y <= 1)
    if(point.path!==undefined){
      check(Array.isArray(point.path) && point.path.length>0 && (samples+=point.path.length)<=2400)
      let prev=0
      const until=Math.min(limit,clicks[index+1]?.timeMs??limit)
      const path=point.path.map(move=>{
        exactKeys(move,["dt","x","y"])
        const {dt,x,y}=move
        check(validTime(dt,prev+1,until-timeMs))
        check(typeof x==="number"&&x>=0&&x<=1&&typeof y==="number"&&y>=0&&y<=1)
        prev=dt
        return {dt,x,y}
      })
      return {timeMs,x,y,path}
    }
    return { timeMs, x, y }
  }) }
}

export function readSound(value: unknown): MixSound {
  exactKeys(value, ["gain", "fadeInMs", "fadeOutMs"])
  const { gain, fadeInMs, fadeOutMs } = value
  check(typeof gain === "number" && gain >= 0 && gain <= 2)
  check(validTime(fadeInMs, 0, 5000) && validTime(fadeOutMs, 0, 5000))
  return { gain, fadeInMs, fadeOutMs }
}

export function readVariant(platform: unknown, mode: unknown, position: unknown): MixVariant {
  check(platform === "tiktok" || platform === "reels" || platform === "shorts" || platform === "youtube")
  check(mode === "fill" || mode === "fit")
  check(typeof position === "number" && position >= 0 && position <= 1)
  return { platform, mode, position }
}

export function defaultVariant(platform: MixPlatform): MixVariant {
  return readVariant(platform, platform === "tiktok" || platform === "reels" ? "fill" : "fit", 0.5)
}

export function init(durationMs: number, platform: MixPlatform): MixHistory {
  check(validTime(durationMs, 1, 300_000), "invalid_video_duration")
  const segments = [{ id: "s0", startMs: 0, endMs: durationMs }]
  return {
    sourceDurationMs: durationMs, source: {}, revision: 0,
    present: { segments, variants: [defaultVariant(platform)] },
    past: [], future: [], pastLabels: [], futureLabels: [],
  }
}

export function duration(m: Montage): number {
  return m.segments.reduce((sum, s) => sum + s.endMs - s.startMs, 0)
}

export function sameVariant(a?: MixVariant, b?: MixVariant): boolean {
  return a?.platform === b?.platform && a?.mode === b?.mode && a?.position === b?.position
}

/** Source ranges never overlap. A split or a reorder preserves coverage, a trim might not. */
export function covers(m: Montage, range: Interval): boolean {
  const overlap = m.segments.reduce((sum, s) =>
    sum + Math.max(0, Math.min(range.endMs, s.endMs) - Math.max(range.startMs, s.startMs)), 0)
  return overlap === range.endMs - range.startMs
}

function cut(m: Montage, range: Interval): Montage {
  check(covers(m, range))
  const segments: Segment[] = []
  for (const s of m.segments) {
    if (s.endMs <= range.startMs || s.startMs >= range.endMs) {
      segments.push(s)
      continue
    }
    const left = s.startMs < range.startMs
    if (left) segments.push({ ...s, endMs: range.startMs })
    if (s.endMs > range.endMs) {
      segments.push({ ...s, startMs: range.endMs, id: left ? "s" + range.endMs : s.id })
    }
  }
  check(segments.length > 0 && segments.length <= maxSegments)
  return { ...m, segments }
}

function edit(m: Montage, op: Operation, limit: number): Montage {
  if (op.type === "demo") {
    const demo = readDemo(op.demo, limit)
    return JSON.stringify(demo) === JSON.stringify(m.demo) ? m : { ...m, demo }
  }
  if (op.type === "sound") {
    const sound = readSound(op.sound)
    if (m.sound && sound.gain === m.sound.gain && sound.fadeInMs === m.sound.fadeInMs &&
      sound.fadeOutMs === m.sound.fadeOutMs) return m
    return { ...m, sound }
  }
  if (op.type === "captions") {
    const captions = readCaptions(op.captions, limit)
    const old = m.captions ?? []
    if (captions.length === old.length && captions.every((c, i) =>
      c.startMs === old[i].startMs && c.endMs === old[i].endMs && c.text === old[i].text &&
      JSON.stringify(c.words) === JSON.stringify(old[i].words))) return m
    return { ...m, captions }
  }
  if (op.type === "cut") return cut(m, interval(op.startMs, op.endMs, limit))
  if (op.type === "variant") {
    const { platform, mode, position } = op.variant
    const next = readVariant(platform, mode, position)
    const index = m.variants.findIndex(v => v.platform === platform)
    if (sameVariant(m.variants[index], next)) return m
    const variants = m.variants.slice()
    variants[index === -1 ? variants.length : index] = next
    return { ...m, variants }
  }

  const index = m.segments.findIndex(s => s.id === op.id)
  check(index !== -1)
  const s = m.segments[index]
  const segments = m.segments.slice()
  switch (op.type) {
    case "split":
      check(segments.length < maxSegments && validTime(op.atMs, s.startMs + 1, s.endMs - 1))
      segments.splice(index, 1, { ...s, endMs: op.atMs }, { ...s, id: "s" + op.atMs, startMs: op.atMs })
      break
    case "trim": {
      const next = interval(op.startMs, op.endMs, s.endMs)
      check(next.startMs >= s.startMs)
      if (s.startMs === next.startMs && s.endMs === next.endMs) return m
      segments[index] = { id: s.id, ...next }
      break
    }
    case "remove":
      check(segments.length > 1)
      segments.splice(index, 1)
      break
    case "move":
      check(validTime(op.toIndex, 0, segments.length - 1))
      if (op.toIndex === index) return m
      segments.splice(index, 1)
      segments.splice(op.toIndex, 0, s)
      break
    default:
      throw new MixError("invalid_video_edit")
  }
  return { ...m, segments }
}

/** No history entry is written until every operation in the group has succeeded. */
export function apply(h: MixHistory, operations: readonly Operation[], label: string): MixHistory {
  check(Array.isArray(operations) && operations.length <= maxSegments)
  check(typeof label === "string" && label.length <= 160)
  const present = operations.reduce<Montage>((m, op) => edit(m, op, h.sourceDurationMs), h.present)
  if (present === h.present) return h
  if (present.captions?.length) mountedCaptions(present)
  return {
    ...h, revision: h.revision + 1, present,
    past: [...h.past, h.present].slice(-maxSteps),
    pastLabels: [...h.pastLabels, label].slice(-maxSteps),
    future: [], futureLabels: [],
  }
}

export function undo(h: MixHistory): MixHistory {
  if (!h.past.length) return h
  return {
    ...h, revision: h.revision + 1, present: h.past[h.past.length - 1],
    past: h.past.slice(0, -1), pastLabels: h.pastLabels.slice(0, -1),
    future: [...h.future, h.present], futureLabels: [...h.futureLabels, h.pastLabels[h.pastLabels.length - 1]],
  }
}

export function redo(h: MixHistory): MixHistory {
  if (!h.future.length) return h
  return {
    ...h, revision: h.revision + 1, present: h.future[h.future.length - 1],
    future: h.future.slice(0, -1), futureLabels: h.futureLabels.slice(0, -1),
    past: [...h.past, h.present], pastLabels: [...h.pastLabels, h.futureLabels[h.futureLabels.length - 1]],
  }
}
