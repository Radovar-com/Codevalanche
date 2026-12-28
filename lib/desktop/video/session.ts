import { maxCaptions, mountedCaptions, readCaptions, type Caption } from "./captions.ts"
import type { DemoClick } from "./demoMotion.ts"
import {
  check, exactKeys, init, interval, maxSegments, maxSteps, readDemo, readSound, readVariant, validTime,
  type MixHistory, type Montage,
} from "./timeline.ts"

const maxLength = 5_500_000
type Tables = { clickSets: DemoClick[][], cues: Caption[] }

// Scope both lookup maps to one serialization. A title edit copies its clicks and
// a caption edit copies every cue, so object identity alone misses equal values.
function pool<T extends object>(items: T[]) {
  const known = new WeakMap<T, number>()
  const ids = new Map<string, number>()
  let length = 0
  return (item: T) => {
    const cached = known.get(item)
    if (cached !== undefined) return cached
    const key = JSON.stringify(item)
    let id = ids.get(key)
    if (id === undefined) {
      length += key.length
      check(length <= maxLength, "video_history_too_large")
      id = items.length
      ids.set(key, id)
      items.push(item)
    }
    known.set(item, id)
    return id
  }
}

function reference<T>(items: T[], id: unknown): T {
  check(validTime(id, 0, items.length - 1))
  return items[id]
}

function readTables(saved: Record<string, unknown>, limit: number, count: number): Tables {
  const { clickSets, cues } = saved
  check(Array.isArray(clickSets) && clickSets.length > 0 && clickSets.length <= count)
  check(Array.isArray(cues) && cues.length <= count * maxCaptions)
  return {
    clickSets: clickSets.map(clicks => readDemo({ title: "", zoom: false, clicks }, limit).clicks),
    cues: cues.map(cue => readCaptions([cue], limit)[0]),
  }
}

function readMontage(value: unknown, limit: number, tables?: Tables): Montage {
  check(value && typeof value === "object")
  const optional = ["captions", "sound", "demo"].filter(key => Object.hasOwn(value, key))
  exactKeys(value, ["segments", "variants", ...optional])
  check(Array.isArray(value.segments) && value.segments.length > 0 && value.segments.length <= maxSegments)
  check(Array.isArray(value.variants) && value.variants.length > 0 && value.variants.length <= 4)
  const segments = value.segments.map((s: unknown) => {
    exactKeys(s, ["id", "startMs", "endMs"])
    check(typeof s.id === "string" && /^s(?:0|[1-9][0-9]{0,5})$/.test(s.id))
    return { id: s.id, ...interval(s.startMs, s.endMs, limit) }
  })
  // The number in each ID is the original split point, at or before its current trimmed start.
  let previousEnd = 0
  for (const s of [...segments].sort((a, b) => a.startMs - b.startMs)) {
    check(validTime(Number(s.id.slice(1)), previousEnd, s.startMs))
    previousEnd = s.endMs
  }
  const variants = value.variants.map((v: unknown) => {
    exactKeys(v, ["platform", "mode", "position"])
    return readVariant(v.platform, v.mode, v.position)
  })
  check(new Set(variants.map(v => v.platform)).size === variants.length)
  const montage: Montage = { segments, variants }
  if (Object.hasOwn(value, "demo")) {
    if (tables) {
      const { demo } = value
      check(demo && typeof demo === "object" && "clicks" in demo)
      montage.demo = readDemo({ ...demo, clicks: [] }, limit)
      montage.demo.clicks = reference(tables.clickSets, demo.clicks)
    } else montage.demo = readDemo(value.demo, limit)
  }
  if (Object.hasOwn(value, "sound")) montage.sound = readSound(value.sound)
  if (Object.hasOwn(value, "captions")) {
    if (tables) {
      check(Array.isArray(value.captions) && value.captions.length <= maxCaptions)
      montage.captions = value.captions.map(id => reference(tables.cues, id)).sort((a, b) => a.startMs - b.startMs)
    } else montage.captions = readCaptions(value.captions, limit)
    // Recheck overlaps and duration after applying each snapshot's cuts.
    mountedCaptions(montage)
  }
  return montage
}

function labels(value: unknown, count: number): string[] {
  check(Array.isArray(value) && value.length === count)
  check(value.every(l => typeof l === "string" && l.length <= 160))
  return value
}

/** Persist the edit list only. The caller scopes the storage key to one local source file. */
export function serializeHistory(h: MixHistory): string {
  const { sourceDurationMs, revision, present, past, future, pastLabels, futureLabels } = h
  let result: string
  if ([present, ...past, ...future].some(m => m.demo)) {
    const tables: Tables = { clickSets: [], cues: [] }
    const clicks = pool(tables.clickSets)
    const cue = pool(tables.cues)
    const pack = ({ demo, captions, ...rest }: Montage) => ({
      ...rest,
      demo: demo && { ...demo, clicks: clicks(demo.clicks) },
      captions: captions?.map(cue),
    })
    result = JSON.stringify({ version: 2, sourceDurationMs, revision, present: pack(present),
      past: past.map(pack), future: future.map(pack), pastLabels, futureLabels, ...tables })
  } else {
    result = JSON.stringify({ version: 1, sourceDurationMs, revision, present, past, future, pastLabels, futureLabels })
  }
  check(result.length <= maxLength, "video_history_too_large")
  return result
}

export function restoreHistory(s: string, durationMs: number): MixHistory {
  // Keep the storage budget independent of recording length.
  check(typeof s === "string" && s.length <= maxLength)
  const saved: unknown = JSON.parse(s)
  const version = saved && typeof saved === "object" && "version" in saved ? saved.version : undefined
  check(version === 1 || version === 2)
  exactKeys(saved, ["version", "sourceDurationMs", "revision", "present", "past", "future", "pastLabels", "futureLabels",
    ...(version === 2 ? ["clickSets", "cues"] : [])])
  check(validTime(durationMs, 1, 300_000) && saved.sourceDurationMs === durationMs)
  check(Array.isArray(saved.past) && Array.isArray(saved.future) && saved.past.length + saved.future.length <= maxSteps)
  check(validTime(saved.revision, saved.past.length + saved.future.length, Number.MAX_SAFE_INTEGER - 1))
  const tables = version === 2 ? readTables(saved, durationMs, 1 + saved.past.length + saved.future.length) : undefined
  const read = (m: unknown) => readMontage(m, durationMs, tables)
  const present = read(saved.present)
  return {
    ...init(durationMs, present.variants[0].platform),
    revision: saved.revision,
    present,
    past: saved.past.map(read),
    future: saved.future.map(read),
    pastLabels: labels(saved.pastLabels, saved.past.length),
    futureLabels: labels(saved.futureLabels, saved.future.length),
  }
}
