import { MixError } from "../../../../lib/desktop/video/error.ts"
type MovieSample = { data: Uint8Array; key: boolean; duration: number }
type SampleInfo = Omit<MovieSample, "data"> & { size: number }
type Samples = MovieSample[] | SampleStore
type Movie = {
  width: number
  height: number
  avcC: Uint8Array
  frames: Samples
  audio?: { channels: number; asc: Uint8Array; samples: Samples; skip: number }
}

const videoRate = 90_000
const audioRate = 48_000
// 300 s at 8 Mb/s AVC + 128 kb/s AAC is ~291 MiB. Allow VBR peaks and the index.
export const maxMovieBytes = 384 * 1024 * 1024
const blockBytes = 2 * 1024 * 1024

function check(ok: boolean): asserts ok {
  if (!ok) throw new MixError("invalid_mp4")
}

// The sink must consume the bytes synchronously. The next packet reuses this buffer.
type BlockSink = { closed: boolean, write(bytes: Uint8Array): void, file?: File }

// Keep only the sample index and one writable block per track on the JS heap.
export class SampleStore {
  readonly entries: SampleInfo[] = []
  private readonly parts: Blob[] = []
  private block = new Uint8Array(0)
  private used = 0
  private readonly budget: { left: number }
  private readonly sink?: BlockSink

  constructor(budget = { left: maxMovieBytes }, sink?: BlockSink) {
    this.budget = budget
    this.sink = sink
  }

  private flush() {
    if (!this.used) return
    const bytes = this.block.subarray(0, this.used)
    if (this.sink) this.sink.write(bytes)
    else this.parts.push(new Blob([bytes]))
    this.used = 0
    if (this.block.length > blockBytes) this.block = new Uint8Array(0)
  }

  add(data: Uint8Array | EncodedAudioChunk | EncodedVideoChunk, key: boolean, duration: number) {
    check(!this.sink?.closed)
    const size = data.byteLength
    check(size > 0 && Number.isInteger(duration) && duration > 0)
    if (size > this.budget.left) throw new MixError("size")
    if (this.used + size > this.block.length) this.flush()
    if (size > this.block.length) this.block = new Uint8Array(Math.max(size, blockBytes))
    const target = this.block.subarray(this.used, this.used + size)
    if (data instanceof Uint8Array) target.set(data)
    else data.copyTo(target)
    this.used += size
    this.budget.left -= size
    this.entries.push({ key, duration, size })
    if (this.used >= blockBytes) this.flush()
  }

  flushBlocks() {
    this.flush()
    this.block = new Uint8Array(0)
  }

  finish() {
    if (this.sink) {
      const { closed, file } = this.sink
      check(closed && !!file && !this.used && file.size === this.entries.reduce((n, entry) => n + entry.size, 0))
      return { entries: this.entries, parts: [file] }
    }
    this.flushBlocks()
    return { entries: this.entries, parts: this.parts }
  }
}

function packed(samples: Samples) {
  if (samples instanceof SampleStore) return samples.finish()
  const store = new SampleStore()
  for (const { data, key, duration } of samples) store.add(data, key, duration)
  return store.finish()
}

function join(...parts: Uint8Array[]) {
  const output = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let offset = 0
  for (const part of parts) {
    output.set(part, offset)
    offset += part.length
  }
  return output
}

function words(values: number[], width = 4) {
  const bytes = new Uint8Array(values.length * width)
  const view = new DataView(bytes.buffer)
  values.forEach((value, i) => {
    if (width === 2) view.setUint16(2 * i, value)
    else view.setUint32(4 * i, value)
  })
  return bytes
}

const uint = (...values: number[]) => words(values)
const short = (...values: number[]) => words(values, 2)
const text = (value: string) => new TextEncoder().encode(value)
const zeros = (size: number) => new Uint8Array(size)
const matrix = uint(65536, 0, 0, 0, 65536, 0, 0, 0, 1 << 30)

function box(type: string, ...parts: Uint8Array[]) {
  return join(uint(8 + parts.reduce((n, p) => n + p.length, 0)), text(type), ...parts)
}

function full(type: string, ...parts: Uint8Array[]) {
  return box(type, uint(0), ...parts)
}

// ISO/IEC 14496-1 descriptor lengths use big-endian groups of seven bits.
function descriptor(tag: number, ...parts: Uint8Array[]) {
  const body = join(...parts)
  const size = [body.length & 127]
  for (let n = body.length >>> 7; n; n >>>= 7) size.unshift(128 | (n & 127))
  return join(Uint8Array.of(tag, ...size), body)
}

function audioEntry(audio: NonNullable<Movie["audio"]>) {
  const config = descriptor(4, Uint8Array.of(0x40, 0x15), zeros(11), descriptor(5, audio.asc))
  const esds = full("esds", descriptor(3, short(2), zeros(1), config, descriptor(6, Uint8Array.of(2))))
  return box("mp4a", zeros(6), short(1), zeros(8), short(audio.channels, 16, 0, 0), uint(audioRate * 65536), esds)
}

function videoEntry(movie: Movie) {
  return box("avc1", zeros(6), short(1), zeros(16), short(movie.width, movie.height),
    uint(72 * 65536, 72 * 65536, 0), short(1), zeros(32), short(24, 65535), box("avcC", movie.avcC))
}

function timing(samples: SampleInfo[]) {
  const runs: number[] = []
  for (const { duration } of samples) {
    if (runs.at(-1) === duration) runs[runs.length - 2]++
    else runs.push(1, duration)
  }
  return full("stts", uint(runs.length / 2), words(runs))
}

type Track = {
  samples: SampleInfo[]
  offset: number
  entry: Uint8Array
  duration: number
  movieDuration: number
  width?: number
  height?: number
  skip?: number
}

function track({ samples, offset, entry, duration, movieDuration, width = 0, height = 0, skip }: Track) {
  const video = skip === undefined
  const id = video ? 1 : 2
  const tkhd = box("tkhd", uint(7, 0, 0, id, 0, movieDuration), zeros(8),
    short(0, 0, video ? 0 : 256, 0), matrix, uint(width * 65536, height * 65536))
  // Segment duration is in movie ticks, media time is in decoded AAC frames.
  // Keep the entire compressed stream in mdhd/stts, excluding priming and tail padding only in playback.
  const edits = video ? zeros(0) : box("edts", full("elst", uint(1, movieDuration, skip), short(1, 0)))
  const mdhd = full("mdhd", uint(0, 0, video ? videoRate : audioRate, duration), short(0x55c4, 0))
  const hdlr = full("hdlr", uint(0), text(video ? "vide" : "soun"), zeros(12), text(video ? "Video\0" : "Audio\0"))
  const header = video ? box("vmhd", uint(1), zeros(8)) : full("smhd", zeros(4))
  const dinf = box("dinf", full("dref", uint(1), box("url ", uint(1))))
  const keys = video ? samples.flatMap((s, i) => s.key ? [i + 1] : []) : []
  const stbl = box("stbl",
    full("stsd", uint(1), entry),
    timing(samples),
    video ? full("stss", uint(keys.length), words(keys)) : zeros(0),
    full("stsc", uint(1, 1, samples.length, 1)),
    full("stsz", uint(0, samples.length), words(samples.map(s => s.size))),
    full("stco", uint(1, offset)))
  return box("trak", tkhd, edits, box("mdia", mdhd, hdlr, box("minf", header, dinf, stbl)))
}

/** AVC in decode order (no B frames), optional raw AAC-LC. One contiguous chunk per track. */
export function muxMp4(movie: Movie): Blob {
  const { width, height, avcC, audio } = movie
  check([width, height].every(n => Number.isInteger(n) && n > 0 && n <= 65535))
  const frames = packed(movie.frames)
  check(!!frames.entries[0]?.key && avcC.length > 0 && avcC.length <= 65535)
  const ftyp = box("ftyp", text("isom"), uint(512), text("isomiso2avc1mp41"))
  const videoOffset = ftyp.length + 8
  const parts: Blob[] = []
  let size = 0
  function append({ entries, parts: blocks }: ReturnType<typeof packed>) {
    let ticks = 0
    for (const { duration } of entries) {
      ticks += duration
      check(ticks <= 0xffffffff)
    }
    for (const block of blocks) {
      size += block.size
      if (size > maxMovieBytes) throw new MixError("size")
      parts.push(block)
    }
    return ticks
  }

  const movieDuration = append(frames)
  const mvhd = full("mvhd", uint(0, 0, videoRate, movieDuration, 65536), short(256, 0), zeros(8),
    matrix, zeros(24), uint(audio ? 3 : 2))
  const videoTrack = track({ samples: frames.entries, offset: videoOffset, entry: videoEntry(movie),
    width, height, duration: movieDuration, movieDuration })
  let audioTrack = zeros(0)
  if (audio) {
    const { channels, asc, skip } = audio
    const samples = packed(audio.samples)
    check(Number.isInteger(channels) && channels > 0 && channels <= 65535 && asc.length > 0 && asc.length <= 65535)
    const offset = videoOffset + size
    const duration = append(samples)
    check(Number.isInteger(skip) && skip >= 0 && skip < duration && skip <= 0x7fffffff)
    audioTrack = track({ samples: samples.entries, offset, entry: audioEntry(audio), duration, movieDuration, skip })
  }
  const moov = box("moov", mvhd, videoTrack, audioTrack)
  if (videoOffset + size + moov.length > maxMovieBytes) throw new MixError("size")
  return new Blob([ftyp, uint(size + 8), text("mdat"), ...parts, moov], { type: "video/mp4" })
}
