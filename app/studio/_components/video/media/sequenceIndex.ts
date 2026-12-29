import { MixError } from "../../../../../lib/desktop/video/error.ts"
import { maxSourceBytes } from "../../../../../lib/desktop/video/renderPlan.ts"
import { cancellable } from "./decodeAudio.ts"

const MiB = 1024 * 1024
const maxSamples = 36_000
const maxIndex = 4 * MiB
const maxPacket = 8 * MiB

function check(ok: unknown): asserts ok {
  if (!ok) throw new MixError("sequence_format")
}

export type MovieBox = { kind: string; start: number; body: number; end: number }
type IndexedSample = { offset: number; size: number; pts: number; duration: number; key: boolean; index: number }
type Table = { kind: string; data: DataView }

// DataViews are confined to the box payload. Malformed field offsets throw
// before they can read an adjacent table, including in an extended-size box.
function header(v: DataView, start: number, end: number): MovieBox {
  const size = v.getUint32(0)
  const kind = String.fromCharCode(v.getUint8(4), v.getUint8(5), v.getUint8(6), v.getUint8(7))
  const length = size === 1 ? Number(v.getBigUint64(8)) : size || end - start
  const body = start + (size === 1 ? 16 : 8)
  check((size || kind === "mdat") && start + length >= body && start + length <= end)
  return { kind, start, body, end: start + length }
}

function children(v: DataView, at = 0) {
  const boxes: Table[] = []
  while (at < v.byteLength) {
    check(boxes.length < 1024)
    const b = header(new DataView(v.buffer, v.byteOffset + at, v.byteLength - at), at, v.byteLength)
    boxes.push({ kind: b.kind, data: new DataView(v.buffer, v.byteOffset + b.body, b.end - b.body) })
    at = b.end
  }
  return boxes
}

function optional(t: Table[], name: string) {
  const matches = t.filter(b => b.kind === name)
  check(matches.length <= 1)
  return matches[0]?.data
}

function one(t: Table[], name: string) {
  const data = optional(t, name)
  check(data)
  return data
}

function version(v: DataView) {
  const n = v.getUint8(0)
  check(n <= 1)
  return n
}

function long(v: DataView, at: number) {
  const n = Number(v.getBigUint64(at))
  check(Number.isSafeInteger(n))
  return n
}

function entries(v: DataView, stride: number) {
  const count = v.getUint32(4)
  check(count <= maxSamples && v.byteLength === 8 + count * stride)
  return count
}

function expand(v: DataView, count: number, signed = false) {
  const values: number[] = []
  const runs = entries(v, 8)
  for (let i = 0; i < runs; i++) {
    const n = v.getUint32(8 + i * 8)
    const value = signed ? v.getInt32(12 + i * 8) : v.getUint32(12 + i * 8)
    check(n && n + values.length <= count)
    for (let j = 0; j < n; j++) values.push(value)
  }
  check(values.length === count)
  return values
}

function indexed(t: Table[], sizes: DataView, samples: IndexedSample[]) {
  const fixed = sizes.getUint32(4), count = sizes.getUint32(8)
  check(count && count <= maxSamples && sizes.byteLength === 12 + (fixed ? 0 : count * 4))
  const durations = expand(one(t, "stts"), count)
  const ctts = optional(t, "ctts")
  const offsets = ctts && expand(ctts, count, version(ctts) === 1)
  const sync = optional(t, "stss")
  const keys = new Set<number>()
  if (sync) {
    const n = entries(sync, 4)
    for (let i = 0; i < n; i++) {
      const key = sync.getUint32(8 + i * 4)
      check(key > 0 && key <= count && !keys.has(key))
      keys.add(key)
    }
  }
  const small = optional(t, "stco"), large = optional(t, "co64")
  check(!!small !== !!large)
  const chunks = entries(small ?? one(t, "co64"), small ? 4 : 8)
  const map = one(t, "stsc"), runs = entries(map, 12)
  check(runs && runs <= chunks && map.getUint32(8) === 1)
  let dts = 0
  for (let i = 0; i < runs; i++) {
    const pos = 8 + 12 * i, n = map.getUint32(pos + 4)
    const first = map.getUint32(pos), end = i + 1 === runs ? chunks + 1 : map.getUint32(pos + 12)
    check(first < end && end <= chunks + 1 && n && map.getUint32(pos + 8) === 1)
    for (let j = first - 1; j < end - 1; j++) {
      let offset = small ? small.getUint32(8 + j * 4) : long(large!, 8 + j * 8)
      check(samples.length + n <= count)
      for (let k = 0; k < n; k++) {
        const index = samples.length, size = fixed || sizes.getUint32(12 + index * 4)
        const duration = durations[index]
        samples.push({ index, offset, size, duration, pts: dts + (offsets?.[index] ?? 0), key: !sync || keys.has(index + 1) })
        offset += size
        dts += duration
      }
    }
  }
  check(samples.length === count)
}

// Resolve defaults in trun -> tfhd -> trex order. Never infer an implicit
// base from an unrelated audio track or concatenate fragments by wall clock.
function fragment(data: DataView, start: number, trex: DataView, samples: IndexedSample[]) {
  const tracks = children(data).filter(t => t.kind === "traf")
  for (const [i, track] of tracks.entries()) {
    const boxes = children(track.data), head = one(boxes, "tfhd")
    if (head.getUint32(4) !== trex.getUint32(4)) continue
    const flags = head.getUint32(0)
    check(!(flags & ~0x02003b) && (flags & 0x020001 || i === 0))
    let pos = 8
    const base = flags & 1 ? long(head, pos) : start
    if (flags & 1) pos += 8
    function field(bit: number, fallback: number) {
      if (!(flags & bit)) return trex.getUint32(fallback)
      pos += 4
      return head.getUint32(pos - 4)
    }
    check(field(2, 8) === 1)
    const duration = field(8, 12), size = field(16, 16), defaults = field(32, 20)
    check(pos === head.byteLength)
    const time = one(boxes, "tfdt")
    let dts = version(time) ? long(time, 4) : time.getUint32(4)
    let offset = base
    for (const { kind, data: run } of boxes) {
      if (kind !== "trun") continue
      const signed = version(run) === 1, opts = run.getUint32(0) & 0xffffff
      const count = run.getUint32(4)
      check(!(opts & ~0xf05) && !(opts & 4 && opts & 0x400) && samples.length + count <= maxSamples)
      let p = 8
      if (opts & 1) { offset = base + run.getInt32(p); p += 4 }
      const first = opts & 4 ? run.getUint32(p) : defaults
      if (opts & 4) p += 4
      for (let j = 0; j < count; j++) {
        const delta = opts & 0x100 ? run.getUint32(p) : duration
        if (opts & 0x100) p += 4
        const bytes = opts & 0x200 ? run.getUint32(p) : size
        if (opts & 0x200) p += 4
        const bits = opts & 0x400 ? run.getUint32(p) : j ? defaults : first
        if (opts & 0x400) p += 4
        let composition = 0
        if (opts & 0x800) { composition = signed ? run.getInt32(p) : run.getUint32(p); p += 4 }
        samples.push({ index: samples.length, offset, size: bytes, duration: delta,
          pts: dts + composition, key: !(bits & 0x10000) && (bits & 0x3000000) !== 0x1000000 })
        dts += delta
        offset += bytes
      }
      check(p === run.byteLength)
    }
  }
}

function editOffset(track: Table[]) {
  const edits = optional(track, "edts")
  if (!edits) return 0
  const list = one(children(edits), "elst")
  const wide = version(list)
  // A single rate-1 media edit handles the common B-frame presentation delay.
  check(entries(list, wide ? 20 : 12) === 1 && list.getUint32(wide ? 24 : 16) === 65536)
  const start = wide ? long(list, 16) : list.getInt32(12)
  check(start >= 0)
  return start
}

// Seconds shown by the edit list, which counts in the movie's time scale; 0 when there is none.
function editSpan(movie: Table[], track: Table[]) {
  const edits = optional(track, "edts")
  if (!edits) return 0
  const list = one(children(edits), "elst"), head = one(movie, "mvhd")
  const scale = head.getUint32(version(head) ? 20 : 12)
  check(scale > 0)
  return (version(list) ? long(list, 8) : list.getUint32(8)) / scale
}

function description(t: Table[]): VideoDecoderConfig {
  const sd = one(t, "stsd"), entries = children(sd, 8)
  check(sd.getUint32(4) === 1 && entries.length === 1)
  const kind = entries[0].kind
  check(kind === "avc1" || kind === "hvc1" || kind === "hev1")
  const video = entries[0].data
  const codedWidth = video.getUint16(24), codedHeight = video.getUint16(26)
  check(codedWidth && codedHeight && codedWidth <= 4096 && codedHeight <= 4096 && codedWidth * codedHeight <= 4096 * 2160)
  const config = children(video, 78)
  check(!optional(config, "sinf") && !optional(config, "clap"))
  const aspect = optional(config, "pasp")
  check(!aspect || aspect.getUint32(0) === aspect.getUint32(4))
  if (kind !== "avc1") {
    // Restrict HEVC to Main, 8-bit 4:2:0. Use the actual profile, tier,
    // constraints and level so WebCodecs can check the local decoder.
    const h = one(config, "hvcC")
    check(h.byteLength >= 23 && h.byteLength <= 65535 && h.getUint8(0) === 1 &&
      (h.getUint8(1) & 0xdf) === 1 && (h.getUint8(16) & 3) === 1 &&
      !(h.getUint8(17) & 7) && !(h.getUint8(18) & 7) && h.getUint8(22) > 0)
    const bytes = new Uint8Array(h.buffer, h.byteOffset, h.byteLength).slice()
    // HEVC compatibility flags appear least-significant bit first in the codec string.
    const flags = parseInt(h.getUint32(2).toString(2).padStart(32, "0").split("").reverse().join(""), 2)
    const constraints = Array.from(bytes.subarray(6, 12))
    while (constraints.length && !constraints[constraints.length - 1]) constraints.pop()
    const suffix = constraints.map(v => "." + v.toString(16).padStart(2, "0")).join("")
    const tier = (bytes[1] & 32) ? "H" : "L"
    const codec = kind + ".1." + flags.toString(16) + "." + tier + bytes[12] + suffix
    return { codec, codedWidth, codedHeight, description: bytes }
  }
  const avc = one(config, "avcC")
  check(avc.byteLength >= 7 && avc.byteLength <= 65535 && avc.getUint8(0) === 1 && (avc.getUint8(5) & 31))
  const bytes = new Uint8Array(avc.buffer, avc.byteOffset, avc.byteLength).slice()
  const profile = Array.from(bytes.subarray(1, 4), b => b.toString(16).padStart(2, "0")).join("")
  return { codec: "avc1." + profile, codedWidth, codedHeight, description: bytes }
}

/** Box layout, one track and its sample tables. The caller checks what the samples mean. */
async function readTrack(file: File, signal: AbortSignal, handler: number) {
  signal.throwIfAborted()
  check(file.size > 0 && file.size <= maxSourceBytes)
  const top: MovieBox[] = []
  let metadata = 0
  const read = async (start: number, end: number) => {
    signal.throwIfAborted()
    const bytes = await cancellable(file.slice(start, end).arrayBuffer(), signal)
    check(bytes.byteLength === end - start)
    return new DataView(bytes)
  }
  for (let at = 0; at < file.size;) {
    check(top.length < 4096)
    const b = header(await read(at, Math.min(file.size, at + 16)), at, file.size)
    if (b.kind === "moov" || b.kind === "moof") metadata += b.end - b.start
    check(metadata <= maxIndex)
    top.push(b)
    at = b.end
  }
  const movies = top.filter(b => b.kind === "moov")
  check(movies.length === 1)
  const movie = children(await read(movies[0].body, movies[0].end))
  const tracks = movie.filter(b => b.kind === "trak").map(b => children(b.data)).filter(track =>
    one(children(one(track, "mdia")), "hdlr").getUint32(8) === handler)
  check(tracks.length === 1)
  const track = tracks[0], tkhd = one(track, "tkhd"), wide = version(tkhd)
  const id = tkhd.getUint32(wide ? 20 : 12)
  const media = children(one(track, "mdia")), mdhd = one(media, "mdhd")
  const rate = mdhd.getUint32(version(mdhd) ? 20 : 12)
  check(rate > 0)
  const tables = children(one(children(one(media, "minf")), "stbl"))
  const sizes = one(tables, "stsz"), edit = editOffset(track)
  const samples: IndexedSample[] = []
  const fragments = top.filter(b => b.kind === "moof")
  if (fragments.length) {
    check(sizes.getUint32(8) === 0)
    const defaults = children(one(movie, "mvex")).filter(b => b.kind === "trex" && b.data.getUint32(4) === id)
    const trex = one(defaults, "trex")
    for (const box of fragments) fragment(await read(box.body, box.end), box.start, trex, samples)
  } else {
    indexed(tables, sizes, samples)
  }
  return { samples, movie, track, tables, rate, edit, tkhd, data: top.filter(b => b.kind === "mdat") }
}

export async function readSequenceIndex(file: File, signal: AbortSignal) {
  const { samples, tables, rate, edit, tkhd, data } = await readTrack(file, signal, 0x76696465)
  const matrix = version(tkhd) ? 52 : 40
  // Chromium MediaRecorder writes a zero homogeneous element for identity.
  check([0, 1 << 30].includes(tkhd.getUint32(matrix + 32)))
  check([65536, 0, 0, 0, 65536, 0, 0, 0].every((v, i) => tkhd.getUint32(matrix + i * 4) === v))
  const config = description(tables)
  check(samples.length && samples[0].key)
  let chunk = 0, previousEnd = 0
  for (const sample of samples) {
    const { offset, size, duration, pts } = sample
    while (chunk < data.length && offset >= data[chunk].end) chunk++
    check(offset >= previousEnd && size > 0 && size <= maxPacket && chunk < data.length &&
      offset >= data[chunk].body && offset + size <= data[chunk].end)
    previousEnd = offset + size
    check(duration > 0 && Number.isSafeInteger(pts) && pts >= edit && pts - edit + duration <= 301 * rate)
    sample.pts = Math.round((pts - edit) * 1e6 / rate)
    sample.duration = Math.round((pts - edit + duration) * 1e6 / rate) - sample.pts
  }
  // Decode in file order. Select by presentation order, including reordered B pictures.
  const display = samples.slice().sort((a, b) => a.pts - b.pts)
  check(display[0].pts === 0)
  for (let i = 0; i + 1 < display.length; i++) {
    const s = display[i], duration = display[i + 1].pts - s.pts
    check(duration > 0)
    s.duration = duration
  }
  const last = display[display.length - 1]
  check(last.duration > 0)
  return { config, samples, display, end: last.pts + last.duration }
}

const packetFrames = 1024
const aacRate = 48_000

// ISO/IEC 14496-1: tag, then a length in groups of seven bits.
function descriptor(v: DataView, at: number, tag: number) {
  check(v.getUint8(at++) === tag)
  let size = 0
  for (let i = 0; i < 4; i++) {
    const byte = v.getUint8(at++)
    size = size * 128 + (byte & 127)
    if (byte < 128) break
  }
  check(at + size <= v.byteLength)
  return { body: at, end: at + size }
}

function aacDescription(t: Table[]) {
  const sd = one(t, "stsd"), entries = children(sd, 8)
  check(sd.getUint32(4) === 1 && entries.length === 1 && entries[0].kind === "mp4a")
  const entry = entries[0].data
  check(entry.getUint16(8) === 0) // QuickTime sound versions move the boxes that follow.
  const v = one(children(entry, 28), "esds")
  const es = descriptor(v, 4, 3)
  check(v.getUint8(es.body + 2) === 0)
  const decoder = descriptor(v, es.body + 3, 4)
  check(v.getUint8(decoder.body) === 0x40)
  const asc = descriptor(v, decoder.body + 13, 5)
  const bytes = new Uint8Array(v.buffer, v.byteOffset + asc.body, asc.end - asc.body).slice()
  const numberOfChannels = (bytes[1] >> 3) & 15
  // AAC-LC at 48 kHz, 1024 frames per packet. Explicit SBR changes the output rate.
  check(bytes.length >= 2 && bytes[0] === 0x11 && (bytes[1] & 0x87) === 0x80 && (numberOfChannels === 1 || numberOfChannels === 2) &&
    !(bytes.length >= 5 && bytes[2] === 0x56 && bytes[3] === 0xe5 && bytes[4] & 0x80))
  return { codec: "mp4a.40.2", sampleRate: aacRate, numberOfChannels, description: bytes }
}

/** The compressed packets of a plain 48 kHz AAC track. Any other layout throws. */
export async function readAacIndex(file: File, signal: AbortSignal) {
  const { samples, movie, track, tables, rate, edit, data } = await readTrack(file, signal, 0x736f756e)
  const config = aacDescription(tables)
  const total = samples.length * packetFrames
  check(rate === aacRate && samples.length && edit < total)
  for (const [i, { offset, size, pts }] of samples.entries()) {
    // MediaRecorder rounds packet times. A real gap needs the browser's own decoder.
    check(Math.abs(pts - i * packetFrames) < packetFrames / 4 && size > 0 &&
      data.some(b => offset >= b.body && offset + size <= b.end))
  }
  return { config, packets: samples.map(({ offset, size }) => ({ offset, size })), skip: edit, packetFrames,
    length: Math.min(total - edit, Math.round(editSpan(movie, track) * aacRate) || total) }
}
