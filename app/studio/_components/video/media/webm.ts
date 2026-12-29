import { MixError } from "../../../../../lib/desktop/video/error.ts"
import { maxSourceBytes } from "../../../../../lib/desktop/video/renderPlan.ts"

// A bounded, seekable WebM subset. Copy only Opus blocks; never pass a video
// file to decodeAudioData. Reject ambiguous tracks, unknown block layouts and
// live clusters without boundaries rather than guessing that audio is absent.
type Element = { id: number, start: number, body: number, end: number }
const segment = 0x18538067, tracks = 0x1654ae6b, cluster = 0x1f43b675
const cache = new WeakMap<File, Blob | null>()
function check(ok: unknown): asserts ok {
  if (!ok) throw new MixError("webm_layout")
}

function integer(bytes: Uint8Array, at: number, length: number) {
  check(length > 0 && length <= 8 && at + length <= bytes.length)
  let n = 0
  for (let i = 0; i < length; i++) n = n * 256 + bytes[at + i]
  check(Number.isSafeInteger(n))
  return n
}

function vint(bytes: Uint8Array, at: number, id = false) {
  const size = Math.clz32(bytes[at]) - 23
  check(size >= 1 && size <= (id ? 4 : 8) && at + size <= bytes.length)
  if (id) return { size, value: integer(bytes, at, size) }
  const mask = 255 >> size
  let value = bytes[at] & mask, unknown = value === mask
  for (let i = at + 1; i < at + size; i++) {
    value = value * 256 + bytes[i]
    unknown = unknown && bytes[i] === 255
  }
  check(unknown || Number.isSafeInteger(value))
  return { size, value: unknown ? -1 : value }
}

function wrap(id: number, parts: Blob[]) {
  const payload = new Blob(parts)
  check(payload.size < 0x0fffffff)
  const header = new Uint8Array(8), view = new DataView(header.buffer)
  view.setUint32(0, id)
  view.setUint32(4, payload.size + 0x10000000)
  return new Blob([header, payload])
}

export async function webmAudio(file: File, signal: AbortSignal): Promise<Blob | null> {
  signal.throwIfAborted()
  check(file.size > 0 && file.size <= maxSourceBytes)
  if (cache.has(file)) return cache.get(file)!
  let budget = 65000
  async function bytes(at: number, end: number) {
    signal.throwIfAborted()
    check(end > at && end <= file.size && end - at <= 64)
    const b = new Uint8Array(await file.slice(at, end).arrayBuffer())
    signal.throwIfAborted()
    check(b.length === end - at)
    return b
  }
  async function element(start: number, limit: number): Promise<Element> {
    check(--budget >= 0)
    const b = await bytes(start, Math.min(start + 12, limit))
    const { value: id, size } = vint(b, 0, true)
    const length = vint(b, size)
    const body = start + size + length.size
    check(length.value >= 0 || id === segment)
    const end = length.value < 0 ? limit : body + length.value
    check(end <= limit)
    return { start, id, body, end }
  }
  async function children(parent: Element, max: number) {
    const list: Element[] = []
    for (let p = parent.body; p < parent.end;) {
      check(list.length < max)
      const child = await element(p, parent.end)
      list.push(child)
      p = child.end
    }
    return list
  }
  function one(all: Element[], id: number) {
    const matches = all.filter(x => x.id === id)
    check(matches.length === 1)
    return matches[0]
  }
  const raw = (x: Element) => file.slice(x.start, x.end)
  const text = async (x: Element) => new TextDecoder().decode(await bytes(x.body, x.end))
  const number = async (x: Element) => integer(await bytes(x.body, x.end), 0, x.end - x.body)

  const header = await element(0, file.size)
  check(header.id === 0x1a45dfa3 && header.end <= 4096)
  check(await text(one(await children(header, 64), 0x4282)) === "webm")
  const movie = await element(header.end, file.size)
  check(movie.id === segment && movie.end === file.size)
  const top = await children(movie, 4096)
  const info = one(top, 0x1549a966), table = one(top, tracks)
  check(info.end - info.start <= 65536 && table.end - table.start <= 65536)
  const fields = await children(info, 64)
  const scale = fields.filter(x => x.id === 0x2ad7b1)
  check(!scale.length || (scale.length === 1 && await number(scale[0]) === 1000000))
  const entries = (await children(table, 16)).filter(x => x.id === 0xae)
  let video = 0, audio = 0, entry: Element | undefined
  for (const track of entries) {
    const props = await children(track, 64)
    check(!props.some(x => x.id === 0x6d80)) // compressed/encrypted track
    const n = await number(one(props, 0xd7)), kind = await number(one(props, 0x83))
    const codec = await text(one(props, 0x86))
    check(n > 0 && n < 127)
    if (kind === 1) {
      check(!video && (codec === "V_VP8" || codec === "V_VP9"))
      video = n
    } else {
      check(kind === 2 && !audio && codec === "A_OPUS")
      const priv = one(props, 0x63a2)
      const head = await bytes(priv.body, priv.end)
      check(head.length === 19 && new TextDecoder().decode(head.subarray(0, 8)) === "OpusHead" &&
        head[8] === 1 && (head[9] === 1 || head[9] === 2) && !head[18])
      audio = n
      entry = track
    }
  }
  check(video && video !== audio)
  const chunks: Blob[] = []
  let videoBlocks = 0, audioBytes = 0, last = -1, count = 0
  for (const group of top.filter(x => x.id === cluster)) {
    const blocks: Blob[] = []
    let time: Element | undefined, base = 0
    for (let p = group.body; p < group.end;) {
      const block = await element(p, group.end)
      p = block.end
      if (block.id === 0xe7) {
        check(!time)
        time = block
        base = await number(time)
        check(base <= 301000)
        continue
      }
      if ([0xa7, 0xab, 0xbf, 0xec].includes(block.id)) continue
      check(time && block.id === 0xa3 && block.end - block.body > 4)
      const b = await bytes(block.body, block.body + 4)
      const track = vint(b, 0)
      check(track.size === 1 && !(b[3] & 6)) // no lacing
      if (track.value === video) { videoBlocks++; continue }
      const at = base + new DataView(b.buffer).getInt16(1)
      check(audio && track.value === audio && at >= 0 && at <= 301000 && at > last)
      last = at
      audioBytes += block.end - block.start
      check(audioBytes <= 16 * 1024 * 1024 && ++count <= 32768)
      blocks.push(raw(block))
    }
    if (time && blocks.length) chunks.push(wrap(cluster, [raw(time), ...blocks]))
  }
  check(videoBlocks && (!audio || chunks.length))
  const result = entry ? new Blob([raw(header), wrap(segment, [raw(info), wrap(tracks, [raw(entry)]), ...chunks])],
    { type: "audio/webm" }) : null
  cache.set(file, result)
  return result
}
