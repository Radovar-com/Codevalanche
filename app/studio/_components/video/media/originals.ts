import { maxSourceBytes, outputFps } from "../../../../../lib/desktop/video/renderPlan.ts"
import { maxSegments, validTime, type Interval, type Segment } from "../../../../../lib/desktop/video/timeline.ts"
import { ensure, projectId } from "../projectCodec.ts"
import type { SourcePart } from "./join.ts"

// Intervals are half-open. start/end refer to the unedited proxy, in/out to the
// input file. Edits narrow these spans but never discard the source needed by Undo.
type OriginalPart = Readonly<Segment & {
  file: File; inMs: number; outMs: number; width: number; height: number; photo: boolean; audio: boolean
}>
export type OriginalCut = OriginalPart & { segmentId: string }
const table = new WeakMap<File, readonly OriginalPart[]>()

export const originals = (file: File) => table.get(file)
export const originalAt = (file: File, sourceMs: number) =>
  originals(file)?.find(p => p.startMs <= sourceMs && sourceMs < p.endMs)

// The first picture of an input is encoded on the first global proxy tick
// at or after its original start. Track this fractional delay in pictures only.
// Edits, saved boundaries and PCM retain their original millisecond positions.
export function proxyDelay(startMs: number) {
  const ticks = startMs * outputFps
  return (Math.ceil(ticks / 1000) * 1000 - ticks) / outputFps
}

export function proxyTime(parts: readonly Interval[] | undefined, sourceMs: number) {
  const part = parts?.find(p => p.startMs <= sourceMs && sourceMs < p.endMs)
  // Stop one decoder tick short of the next file, even on a short final frame.
  return part ? Math.min(part.endMs - .001, sourceMs + proxyDelay(part.startMs)) : sourceMs
}

export function originalCuts(file: File, segments: readonly Segment[]): OriginalCut[] {
  const parts = originals(file)
  if (!parts) return []
  const result: OriginalCut[] = []
  for (const s of segments) for (const p of parts) {
    if (p.startMs >= s.endMs) break
    if (p.endMs <= s.startMs) continue
    const startMs = Math.max(s.startMs, p.startMs), endMs = Math.min(s.endMs, p.endMs)
    result.push({ ...p, segmentId: s.id, startMs, endMs,
      inMs: p.inMs + (startMs - p.startMs), outMs: p.outMs - (p.endMs - endMs) })
  }
  return result
}

// The budget applies to the actual retained inputs, even when extending a small proxy.
export function originalBytes(files: readonly File[]) {
  const inputs = new Set<File>()
  for (const file of files) {
    const prior = originals(file)
    if (prior) for (const part of prior) inputs.add(part.file)
    else inputs.add(file)
  }
  let bytes = 0
  for (const file of inputs) bytes += file.size
  return bytes
}

// Extend from the originals to avoid repeatedly re-encoding earlier proxies.
// Reusing the same File (or an entire assembly) still creates distinct occurrences.
export function collectOriginals(parts: readonly SourcePart[]) {
  const rows: OriginalPart[] = [], ids = new Set<string>()
  let offset = 0
  for (const { file, ms, width, height, photo, audio } of parts) {
    const prior = originals(file)
    if (prior) ensure(prior.at(-1)?.endMs === ms)
    const inputs = prior ?? [{ file, id: crypto.randomUUID(), startMs: 0, endMs: ms,
      inMs: 0, outMs: ms, width, height, photo, audio }]
    ensure(rows.length + inputs.length <= maxSegments, "segments")
    for (const part of inputs) {
      const id = ids.has(part.id) ? crypto.randomUUID() : part.id
      ids.add(id)
      rows.push(Object.freeze({ ...part, id, startMs: offset + part.startMs, endMs: offset + part.endMs }))
    }
    offset += ms
  }
  return Object.freeze(rows)
}

export function attachOriginals(proxy: File, rows: readonly OriginalPart[] | undefined) {
  if (rows) table.set(proxy, rows)
  return proxy
}

// Structured-clone the files once in the immutable source record, never in the
// history, list or JSON. File identity distinguishes same-name, same-size inputs.
type OriginalBundle = { version: 1; files: File[]; parts: (Omit<OriginalPart, "file"> & { ref: number })[] }
export function packOriginals(file: File, durationMs: number): OriginalBundle | undefined {
  const rows = originals(file)
  if (!rows) return
  const files = [...new Set(rows.map(p => p.file))]
  const parts = rows.map(({ file, ...part }) => ({ ...part, ref: files.indexOf(file) }))
  const data = { version: 1 as const, files, parts }
  readOriginals(data, durationMs)
  return data
}

export function readOriginals(raw: unknown, durationMs: number): readonly OriginalPart[] | undefined {
  if (raw === undefined) return // Projects saved before the optional source map.
  ensure(raw && typeof raw === "object")
  const { version, files, parts } = raw as OriginalBundle
  ensure(version === 1 && Array.isArray(parts) && parts.length > 0 && parts.length <= maxSegments)
  ensure(Array.isArray(files) && files.length > 0 && files.length <= parts.length)
  let bytes = 0
  for (const f of files) {
    ensure(f instanceof File && f.size > 0 && f.name && Number.isSafeInteger(f.lastModified))
    bytes += f.size
  }
  ensure(bytes <= maxSourceBytes && validTime(durationMs, 1, 300_000))
  const used = new Set<number>(), ids = new Set<string>(), rows: OriginalPart[] = []
  let offset = 0
  for (const p of parts) {
    ensure(p && typeof p === "object")
    const { id, ref, startMs, endMs, inMs, outMs, width, height, photo, audio } = p
    ensure(!ids.has(projectId(id)) && validTime(ref, 0, files.length - 1))
    ensure(startMs === offset && validTime(endMs, startMs + 34, durationMs))
    // Version 1 stores whole media. Only originalCuts projects trimmed intervals.
    ensure(inMs === 0 && outMs === endMs - startMs)
    ensure(validTime(width, 1, 48_000_000) && validTime(height, 1, 48_000_000))
    ensure(typeof photo === "boolean" && typeof audio === "boolean" &&
      (!photo || (!audio && width * height <= 48_000_000)))
    ids.add(id)
    used.add(ref)
    offset = endMs
    rows.push(Object.freeze({ id, file: files[ref], startMs, endMs, inMs, outMs, width, height, photo, audio }))
  }
  ensure(offset === durationMs && used.size === files.length)
  return Object.freeze(rows)
}
