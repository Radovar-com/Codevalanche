import { MixError } from "../../../../../lib/desktop/video/error.ts"
import { maxSourceBytes } from "../../../../../lib/desktop/video/renderPlan.ts"
import { webmAudio } from "./webm.ts"
import type { MovieBox } from "./sequenceIndex.ts"

const MiB = 1024 * 1024
const maxMovieIndex = 2 * MiB
const maxEncodedAudio = 16 * MiB
// Five minutes at 48 kHz can store each of 14,063 AAC packets separately.
const maxChunks = 32768
const maxSamples = 32768

export class NoAudioTrack extends Error {}
class UnsupportedLayout extends Error {}

function requireLayout(ok: unknown): asserts ok {
  if (!ok) throw new UnsupportedLayout("audio_format")
}

// Web Audio cannot interrupt a native decode. Discard its result on cancellation.
export async function cancellable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let cancel: () => void = () => {}
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason)
    if (signal.aborted) cancel()
    else signal.addEventListener("abort", cancel, { once: true })
  })
  try {
    return await Promise.race([work, aborted])
  } finally {
    signal.removeEventListener("abort", cancel)
  }
}

async function read(blob: Blob, signal: AbortSignal) {
  signal.throwIfAborted()
  const out = new Uint8Array(blob.size)
  for (let at = 0; at < blob.size; at += MiB) {
    signal.throwIfAborted()
    const part = blob.slice(at, at + MiB)
    const bytes = await cancellable(part.arrayBuffer(), signal)
    if (bytes.byteLength !== part.size) throw new MixError("audio_read")
    out.set(new Uint8Array(bytes), at)
  }
  return out.buffer
}


function box(view: DataView, at: number, limit: number, base = 0): MovieBox {
  requireLayout(at + 8 <= view.byteLength)
  const kind = String.fromCharCode(...new Uint8Array(view.buffer, at + 4, 4))
  const size = view.getUint32(at)
  const header = size === 1 ? 16 : 8
  const start = base + at
  requireLayout(at + header <= view.byteLength)
  const length = size === 1 ? Number(view.getBigUint64(at + 8)) : size || limit - start
  requireLayout(length >= header && length <= limit - start && (size || kind === "mdat"))
  return { kind, start, body: start + header, end: start + length }
}

function children(view: DataView, parent: MovieBox) {
  const boxes: MovieBox[] = []
  for (let at = parent.body; at < parent.end;) {
    requireLayout(boxes.length < 512)
    const child = box(view, at, parent.end)
    boxes.push(child)
    at = child.end
  }
  return boxes
}

function one(boxes: MovieBox[], kind: string) {
  const matches = boxes.filter(b => b.kind === kind)
  requireLayout(matches.length === 1)
  return matches[0]
}

function header(kind: string, size: number) {
  const bytes = new Uint8Array(8)
  new DataView(bytes.buffer).setUint32(0, size)
  bytes.set(new TextEncoder().encode(kind), 4)
  return bytes
}

// Keep the audio track (including its edit list and sample timing) byte for
// byte except for chunk offsets. stsc maps runs of chunks to sample counts,
// stsz gives compressed sizes, and stco/co64 addresses the original file.
function audioChunks(file: File, view: DataView, tables: MovieBox[], data: MovieBox[], offset: number) {
  const offsets = one(tables, tables.some(b => b.kind === "co64") ? "co64" : "stco")
  const sizes = one(tables, "stsz"), runs = one(tables, "stsc")
  const width = offsets.kind === "co64" ? 8 : 4
  requireLayout(offsets.body + 8 <= offsets.end && sizes.body + 12 <= sizes.end && runs.body + 8 <= runs.end)
  const count = view.getUint32(offsets.body + 4)
  const fixed = view.getUint32(sizes.body + 4), samples = view.getUint32(sizes.body + 8)
  const entries = view.getUint32(runs.body + 4)
  requireLayout(count > 0 && count <= maxChunks && offsets.body + 8 + count * width === offsets.end)
  requireLayout(samples > 0 && samples <= maxSamples && sizes.body + 12 + (fixed ? 0 : samples * 4) === sizes.end)
  requireLayout(entries > 0 && entries <= count && runs.body + 8 + entries * 12 === runs.end)
  const chunks: Blob[] = []
  let sample = 0, bytes = 0
  for (let run = runs.body + 8; run < runs.end; run += 12) {
    const first = view.getUint32(run), n = view.getUint32(run + 4)
    const next = run + 12 === runs.end ? count + 1 : view.getUint32(run + 12)
    requireLayout(first === chunks.length + 1 && next > first && next <= count + 1 && n > 0)
    for (let i = first; i < next; i++) {
      requireLayout(sample + n <= samples)
      let size = 0
      for (let j = 0; j < n; j++, sample++) size += fixed || view.getUint32(sizes.body + 12 + sample * 4)
      const field = offsets.body + 8 + (i - 1) * width
      const at = width === 4 ? view.getUint32(field) : Number(view.getBigUint64(field))
      requireLayout(size > 0 && data.some(b => at >= b.body && at + size <= b.end))
      if (bytes + size > maxEncodedAudio) throw new MixError("audio_size")
      chunks.push(file.slice(at, at + size))
      if (width === 4) view.setUint32(field, offset + bytes)
      else view.setBigUint64(field, BigInt(offset + bytes))
      bytes += size
    }
  }
  requireLayout(sample === samples)
  return [header("mdat", bytes + 8), ...chunks]
}

// MediaRecorder writes an initialization movie followed by moof/mdat pairs.
// Preserve decode times and sample durations, relocating only the audio runs.
async function fragmented(file: File, signal: AbortSignal, top: MovieBox[], ftyp: MovieBox, index: ArrayBuffer,
  mvhd: MovieBox, track: MovieBox, mvex: MovieBox) {
  const view = new DataView(index)
  const tkhd = one(children(view, track), "tkhd")
  const idAt = tkhd.body + (view.getUint8(tkhd.body) === 1 ? 20 : 12)
  requireLayout(idAt + 4 <= tkhd.end)
  const id = view.getUint32(idAt)
  const trex = one(children(view, mvex).filter(b => b.kind === "trex" &&
    b.body + 24 <= b.end && view.getUint32(b.body + 4) === id), "trex")
  const defaultSize = view.getUint32(trex.body + 16)
  const extendsSize = 8 + trex.end - trex.start
  const size = 8 + mvhd.end - mvhd.start + track.end - track.start + extendsSize
  const out: BlobPart[] = [file.slice(0, ftyp.end), header("moov", size), index.slice(mvhd.start, mvhd.end),
    index.slice(track.start, track.end), header("mvex", extendsSize), index.slice(trex.start, trex.end)]
  let metadata = index.byteLength, payload = 0, count = 0
  for (const [i, moof] of top.entries()) {
    if (moof.kind !== "moof") continue
    metadata += moof.end - moof.start
    if (metadata > maxMovieIndex) throw new MixError("audio_size")
    const block = await read(file.slice(moof.start, moof.end), signal)
    const v = new DataView(block)
    const boxes = children(v, box(v, 0, block.byteLength)), mfhd = one(boxes, "mfhd")
    const matches = boxes.filter(b => b.kind === "traf").map(traf => {
      const fields = children(v, traf), tfhd = one(fields, "tfhd")
      requireLayout(tfhd.body + 8 <= tfhd.end)
      return { traf, fields, tfhd }
    }).filter(t => v.getUint32(t.tfhd.body + 4) === id)
    if (!matches.length) continue
    const mdat = top[i + 1]
    requireLayout(matches.length === 1 && mdat?.kind === "mdat")
    const { traf, fields, tfhd } = matches[0]
    const flags = v.getUint32(tfhd.body)
    requireLayout((flags & 0x020001) === 0x020000) // default-base-is-moof
    const sizeAt = tfhd.body + 8 + (flags & 2 ? 4 : 0) + (flags & 8 ? 4 : 0)
    requireLayout(!(flags & 16) || sizeAt + 4 <= tfhd.end)
    const fixed = flags & 16 ? v.getUint32(sizeAt) : defaultSize
    const headSize = 8 + mfhd.end - mfhd.start + traf.end - traf.start
    const parts: Blob[] = []
    let bytes = 0
    const runs = fields.filter(b => b.kind === "trun")
    requireLayout(runs.length)
    for (const run of runs) {
      requireLayout(run.body + 12 <= run.end)
      const opts = v.getUint32(run.body), n = v.getUint32(run.body + 4)
      count += n
      requireLayout((opts & 1) && count <= maxSamples)
      const at = moof.start + v.getInt32(run.body + 8)
      const first = run.body + 12 + (opts & 4 ? 4 : 0)
      const stride = 4 * [0x100, 0x200, 0x400, 0x800].filter(mask => opts & mask).length
      requireLayout(first + stride * n === run.end)
      let length = 0
      for (let j = 0; j < n; j++) {
        length += opts & 0x200 ? v.getUint32(first + j * stride + (opts & 0x100 ? 4 : 0)) : fixed
      }
      requireLayout((n === 0 || length > 0) && at >= mdat.body && at + length <= mdat.end)
      v.setInt32(run.body + 8, headSize + 8 + bytes)
      if (!n) continue
      payload += length
      if (payload > maxEncodedAudio) throw new MixError("audio_size")
      parts.push(file.slice(at, at + length))
      bytes += length
    }
    // MediaRecorder can finish video after audio with a zero-sample trun.
    if (!bytes) continue
    out.push(header("moof", headSize), block.slice(mfhd.start, mfhd.end), block.slice(traf.start, traf.end),
      header("mdat", bytes + 8), ...parts)
  }
  requireLayout(payload)
  return new Blob(out, { type: "audio/mp4" })
}

async function isoLayout(file: File, signal: AbortSignal) {
  const top: MovieBox[] = []
  for (let at = 0; at < file.size;) {
    // Allow five minutes of alternating moof/mdat pairs with subsecond fragments.
    requireLayout(top.length < 4096)
    const prefix = await read(file.slice(at, at + 16), signal)
    const current = box(new DataView(prefix), 0, file.size, at)
    top.push(current)
    at = current.end // Skip the video payload, even when moov is at the end.
  }
  const ftyp = one(top, "ftyp"), movie = one(top, "moov")
  const data = top.filter(b => b.kind === "mdat" && b.end > b.body)
  requireLayout(ftyp.start === 0 && ftyp.end <= 4096 && data.length)
  if (movie.end - movie.start > maxMovieIndex) throw new MixError("audio_size")
  const index = await read(file.slice(movie.start, movie.end), signal)
  const view = new DataView(index)
  const boxes = children(view, box(view, 0, index.byteLength))
  requireLayout(!boxes.some(b => b.kind === "cmov"))
  const fragments = top.some(b => b.kind === "moof")
  requireLayout(fragments === boxes.some(b => b.kind === "mvex"))
  const tracks = boxes.filter(b => b.kind === "trak").map(track => {
    const media = children(view, one(children(view, track), "mdia"))
    const handler = one(media, "hdlr")
    requireLayout(handler.end - handler.body >= 25 && view.getUint32(handler.body) === 0 &&
      view.getUint32(handler.body + 4) === 0 && view.getUint8(handler.end - 1) === 0)
    return { track, media, kind: view.getUint32(handler.body + 8) }
  })
  return { top, ftyp, data, index, view, boxes, fragments, tracks }
}

/** Classify the video sample entry from moov, never from an arbitrary byte match in mdat. */
export async function isoVideoCodec(file: File, signal: AbortSignal) {
  const { tracks, view } = await isoLayout(file, signal)
  const video = tracks.filter(t => t.kind === 0x76696465)
  requireLayout(video.length === 1)
  const tables = children(view, one(children(view, one(video[0].media, "minf")), "stbl"))
  const sd = one(tables, "stsd")
  requireLayout(sd.body + 16 <= sd.end && view.getUint32(sd.body + 4) === 1)
  const entry = box(view, sd.body + 8, sd.end)
  requireLayout(entry.end === sd.end)
  return entry.kind
}

async function audioMovie(file: File, signal: AbortSignal) {
  const { top, ftyp, data, index, view, boxes, fragments, tracks } = await isoLayout(file, signal)
  if (tracks.length && tracks.every(t => t.kind === 0x76696465)) throw new NoAudioTrack("audio_format") // vide
  const audio = tracks.filter(t => t.kind === 0x736f756e) // soun
  requireLayout(audio.length === 1)
  const { track, media } = audio[0]
  const tables = children(view, one(children(view, one(media, "minf")), "stbl"))
  const description = one(tables, "stsd")
  requireLayout(description.end >= description.body + 16 && view.getUint32(description.body + 4) === 1 &&
    view.getUint32(description.body + 12) === 0x6d703461) // mp4a
  const mvhd = one(boxes, "mvhd")
  if (fragments) {
    // Do not discard leading samples in hybrid (indexed + fragmented) files.
    const sizes = one(tables, "stsz")
    requireLayout(sizes.body + 12 === sizes.end && view.getUint32(sizes.body + 8) === 0)
    return fragmented(file, signal, top, ftyp, index, mvhd, track, one(boxes, "mvex"))
  }
  const size = 8 + mvhd.end - mvhd.start + track.end - track.start
  const parts = audioChunks(file, view, tables, data, ftyp.end + size + 8)
  return new Blob([file.slice(0, ftyp.end), header("moov", size), index.slice(mvhd.start, mvhd.end),
    index.slice(track.start, track.end), ...parts], { type: "audio/mp4" })
}

/** Decode the selected sound only. Never fall back to reading the entire movie. */
export async function decodeAudio(file: File, signal: AbortSignal, sampleRate: number, duration?: number): Promise<AudioBuffer> {
  signal.throwIfAborted()
  if (!file.size || file.size > maxSourceBytes) throw new MixError("audio_size")
  if (duration !== undefined && Number.isFinite(duration) && duration > 300) throw new MixError("audio_duration")
  const mp4 = /\.(mp4|m4a|mov)$/iu.test(file.name) || file.type === "video/mp4" || file.type === "audio/mp4"
  const source = /\.webm$/iu.test(file.name) ? await webmAudio(file, signal) : mp4 ? await audioMovie(file, signal) : file
  if (!source) throw new NoAudioTrack("audio_format")
  const bytes = await read(source, signal)
  signal.throwIfAborted()
  const decoder = new OfflineAudioContext(2, 1, sampleRate)
  const buffer = await cancellable(decoder.decodeAudioData(bytes), signal)
  signal.throwIfAborted()
  return buffer
}
