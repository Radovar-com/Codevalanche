import test from "node:test"
import assert from "node:assert/strict"
import { muxMp4 } from "../../app/studio/_components/video/mp4.ts"
import { readSequenceIndex } from "../../app/studio/_components/video/media/sequenceIndex.ts"
import { openSequence } from "../../app/studio/_components/video/media/sequence.ts"

const signal = new AbortController().signal
const source = (bytes: Uint8Array) => new File([Uint8Array.from(bytes)], "source.mp4")
const video = () => muxMp4({
  width: 320, height: 240, avcC: Uint8Array.of(1, 66, 0, 30, 255, 225, 0, 1, 103, 1, 0, 1, 104),
  frames: [3000, 9000, 3000, 3000].map((duration, i) => ({ duration, key: i % 2 === 0, data: Uint8Array.of(i) })),
})
const words = (...values: number[]) => {
  const b = Buffer.alloc(values.length * 4)
  values.forEach((v, i) => b.writeUInt32BE(v >>> 0, 4 * i))
  return b
}
const box = (kind: string, ...data: Buffer[]) => {
  const body = Buffer.concat(data)
  return Buffer.concat([words(8 + body.length), Buffer.from(kind), body])
}

// Small metadata-only fixture. Signed offsets reorder the third picture ahead
// of the second, with default duration and size inherited from trex.
async function fragmented() {
  const bytes = Buffer.from(await video().arrayBuffer())
  const stsd = bytes.indexOf("stsd") - 4, tkhd = bytes.indexOf("tkhd") - 4
  const mdhd = bytes.indexOf("mdhd") - 4, hdlr = bytes.indexOf("hdlr") - 4
  const at = (i: number) => bytes.subarray(i, i + bytes.readUInt32BE(i))
  const stbl = box("stbl", at(stsd), box("stsz", words(0, 0, 0)))
  const mdia = box("mdia", at(mdhd), at(hdlr), box("minf", stbl))
  const moov = box("moov", box("trak", at(tkhd), mdia), box("mvex", box("trex", words(0, 1, 1, 3000, 1, 65536))))
  const moof = (offset: number) => box("moof", box("traf",
    box("tfhd", words(0x020000, 1)), box("tfdt", words(0x01000000, 0, 0)),
    box("trun", words(0x01000805, 3, offset, 0x02000000, 0, 3000, -3000))))
  return Buffer.concat([at(0), moov, moof(moof(0).length + 8), box("mdat", Buffer.from([1, 2, 3]))])
}

test("VFR uses cumulative timestamps, with exact microsecond boundaries", async () => {
  const file = new File([video()], "sample.mp4")
  const index = await readSequenceIndex(file, signal)
  assert.deepEqual(index.samples.map(s => [s.pts, s.duration, s.key]),
    [[0, 33333, true], [33333, 100000, false], [133333, 33334, true], [166667, 33333, false]])
  assert.equal(index.end, 200000)
  assert.equal(index.config.codec, "avc1.42001e")
})

test("fragmented MP4 respects decode order, signed presentation offsets and track defaults", async () => {
  const index = await readSequenceIndex(source(await fragmented()), signal)
  assert.deepEqual(index.display.map(s => s.index), [0, 2, 1])
  assert.deepEqual(index.samples.map(s => s.pts), [0, 66667, 33333])
  assert.deepEqual(index.samples.map(s => s.key), [true, false, false])
  assert.equal(index.end, 100000)
})

test("reject truncated boxes, bad tables, huge counts, external offsets and unsupported codecs", async () => {
  const b = Buffer.from(await video().arrayBuffer())
  for (const [type, field, value] of [
    ["stco", 8, 1], ["stsz", 8, 0xffffffff], ["stts", 8, 0], ["stsc", 12, 0],
    ["stss", 8, 2], ["avc1", -4, 0x68766331], ["mdhd", 12, 0], ["tkhd", 40, 0],
  ] as const) {
    const bad = Buffer.from(b)
    bad.writeUInt32BE(value, bad.lastIndexOf(type) + 4 + field)
    await assert.rejects(readSequenceIndex(source(bad), signal), type)
  }
  for (const n of [0, 7, b.length - 1]) await assert.rejects(readSequenceIndex(source(b.subarray(0, n)), signal))
  const frag = await fragmented()
  frag.writeUInt32BE(0, frag.indexOf("trun") + 12)
  await assert.rejects(readSequenceIndex(source(frag), signal))
})

test("abort precedes file reads and WebCodecs feature checks", async () => {
  const file = new File([], "empty.mp4")
  const reason = new Error("cancel")
  await assert.rejects(openSequence(file, AbortSignal.abort(reason)), reason)
  await assert.rejects(readSequenceIndex(file, AbortSignal.abort(reason)), reason)
})

test("failed hardware session retries, then seeks once per cut and releases borrowed frames", async () => {
  const calls: string[] = []
  const freed: number[] = []
  const submitted: number[] = []
  class Decoder {
    static async isConfigSupported() { return { supported: true } }
    decodeQueueSize = 0
    init: VideoDecoderInit
    constructor(init: VideoDecoderInit) { this.init = init }
    configure(config: VideoDecoderConfig) {
      calls.push(config.hardwareAcceleration!)
      if (config.hardwareAcceleration === "prefer-hardware") throw new Error("session unavailable")
    }
    decode({ timestamp, duration }: EncodedVideoChunkInit) {
      submitted.push(timestamp)
      queueMicrotask(() => this.init.output({ timestamp, duration, displayWidth: 320, displayHeight: 240,
        close() { freed.push(timestamp) } } as VideoFrame))
    }
    async flush() {}
    close() {}
  }
  class Packet {
    constructor(init: EncodedVideoChunkInit) { Object.assign(this, init) }
  }
  const globals = { VideoDecoder: Decoder, EncodedVideoChunk: Packet }
  const restore = Object.keys(globals).map(key => {
    const saved = Object.getOwnPropertyDescriptor(globalThis, key)
    return () => saved ? Object.defineProperty(globalThis, key, saved) : Reflect.deleteProperty(globalThis, key)
  })
  const control = new AbortController()
  try {
    Object.assign(globalThis, globals)
    const seq = await openSequence(new File([video()], "test.mp4"), control.signal)
    await seq.frameAt(0)
    assert.deepEqual(submitted, [0, 33333])
    const frame = await seq.frameAt(50)
    assert.equal(frame.timestamp, 33333)
    assert.equal(await seq.frameAt(132), frame)
    assert.equal((await seq.frameAt(134)).timestamp, 133333)
    assert.ok(freed.includes(33333))
    assert.deepEqual(calls, ["prefer-hardware", "no-preference"])
    assert.equal((await seq.frameAt(0)).timestamp, 0)
    assert.equal(calls.length, 3)
    control.abort()
    await assert.rejects(seq.frameAt(0), { name: "AbortError" })
    seq.close()
    assert.equal(submitted.length, 6)
    assert.equal(freed.length, submitted.length)
  } finally {
    control.abort()
    for (const reset of restore) reset()
  }
})
