import assert from "node:assert/strict"
import test from "node:test"
import {
  decodeSound, levels, mixSound, mountedPeakGain, peakGain, silences, wav, type MixSound,
} from "../../app/studio/_components/video/audio/engine.ts"
import { apply, init, undo } from "../../lib/desktop/video/model.ts"

// Node has no Web Audio. Keep the sample arrays real and stub only allocation.
class Samples {
  length: number
  sampleRate: number
  numberOfChannels: number
  data: Float32Array[]
  constructor({ length, sampleRate, numberOfChannels = 1 }: AudioBufferOptions) {
    this.length = length
    this.sampleRate = sampleRate
    this.numberOfChannels = numberOfChannels
    this.data = Array.from({ length: numberOfChannels }, () => new Float32Array(length))
  }
  getChannelData(i: number) { return this.data[i] }
}
const original = Object.getOwnPropertyDescriptor(globalThis, "AudioBuffer")
test.before(() => Object.defineProperty(globalThis, "AudioBuffer", { configurable: true, value: Samples }))
test.after(() => {
  if (original) Object.defineProperty(globalThis, "AudioBuffer", original)
  else Reflect.deleteProperty(globalThis, "AudioBuffer")
})

const neutral: MixSound = { gain: 1, fadeInMs: 0, fadeOutMs: 0 }
const source = (length: number, numberOfChannels = 1, sampleRate = 8000) =>
  new AudioBuffer({ length, numberOfChannels, sampleRate })
const close = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-6,
  String(actual) + " vs " + expected)

test("empty, unsupported, oversized and cancelled imports never reach a decoder", async () => {
  const ac = new AbortController()
  await assert.rejects(decodeSound(new File([], "x.wav"), ac.signal), /audio_format/)
  await assert.rejects(decodeSound(new File(["x"], "x.txt"), ac.signal), /audio_format/)
  const file = new File(["x"], "clip.MP4")
  Object.defineProperty(file, "size", { value: 320 * 1024 ** 2 + 1 })
  await assert.rejects(decodeSound(file, ac.signal), /audio_size/)
  ac.abort()
  await assert.rejects(decodeSound(file, ac.signal), { name: "AbortError" })
})

test("a split is inaudible even with fractional frame positions and many pieces", () => {
  const b = source(44100, 1, 44100)
  const data = b.getChannelData(0)
  for (let i = 0; i < data.length; i++) data[i] = (i % 19) / 20
  const h = apply(init(1000, "youtube"), Array.from({ length: 200 }, (_, i) =>
    ({ type: "split" as const, id: "s0", atMs: 200 - i })), "split")
  const mixed = mixSound(b, h.present, neutral)
  assert.equal(mixed.numberOfChannels, 1)
  assert.equal(mixed.sampleRate, 44100)
  assert.deepEqual(mixed.getChannelData(0), data)
  assert.notEqual(mixed.getChannelData(0), data)
})

test("cut and move use source time, smooth the join and preserve the original for undo", () => {
  const b = source(24000, 2)
  const left = b.getChannelData(0)
  left.fill(0.25, 0, 8000)
  left.fill(1, 8000, 16000)
  left.fill(-0.5, 16000)
  b.getChannelData(1).fill(-0.125)
  const h = apply(init(3000, "youtube"), [
    { type: "cut", startMs: 1000, endMs: 2000 },
    { type: "move", id: "s2000", toIndex: 0 },
    { type: "sound", sound: { ...neutral, gain: 2 } },
  ], "mix")
  const result = mixSound(b, h.present, h.present.sound!)
  assert.equal(result.length, 16000)
  const out = result.getChannelData(0)
  close(out[4000], -1)
  close(out[12000], 0.5)
  close(result.getChannelData(1)[4000], -0.25)
  close(out[7999], 0)
  close(out[8000], 0)
  for (let i = 7975; i < 8025; i++) assert.ok(Math.abs(out[i] - out[i - 1]) < 0.05)
  close(left[9000], 1)
  assert.deepEqual(mixSound(b, undo(h).present, neutral).getChannelData(0), left)
})

test("fades span the mounted edit and shrink in proportion, flooring milliseconds", () => {
  const b = source(16000)
  b.getChannelData(0).fill(1)
  const h = apply(init(2000, "youtube"), [{ type: "cut", startMs: 500, endMs: 1500 }], "cut")
  const out = mixSound(b, h.present, { gain: 0.5, fadeInMs: 4000, fadeOutMs: 2000 }).getChannelData(0)
  close(out[0], 0)
  close(out[333 * 8], 0.25)
  close(out[666 * 8], 0.5)
  close(out[7999 - 111 * 8], 1 / 6)
  close(out[7999], 0)
})

test("one ceiling preserves channel ratios and dynamics even when doubling would clip", () => {
  const b = source(8000, 2)
  b.getChannelData(0).fill(0.375)
  b.getChannelData(1).fill(-0.75)
  const m = init(1000, "shorts").present
  const result = mixSound(b, m, { ...neutral, gain: 2 })
  close(result.getChannelData(0)[32], 0.5)
  close(result.getChannelData(1)[32], -1)
  close(peakGain(b) * 0.75, 10 ** (-1 / 20))
  assert.deepEqual(levels(mixSound(b, m, { ...neutral, gain: 0 }), 2), [0, 0])
})

test("auto level measures peaks above unity after cuts and fades, before the manual safety ceiling", () => {
  const b = source(16000, 2)
  b.getChannelData(0)[4000] = 2 // removed
  b.getChannelData(0)[8800] = 1.75 // attenuated by the fitted fade-in
  b.getChannelData(1)[12000] = -1.25
  const m = apply(init(2000, "youtube"), [{ type: "cut", startMs: 0, endMs: 1000 }], "cut").present
  const sound = { gain: 2, fadeInMs: 1001, fadeOutMs: 999 }
  const gain = mountedPeakGain(b, m, sound)
  const target = 10 ** (-1 / 20)
  close(gain, target / 1.25)
  close(levels(mixSound(b, m, { ...sound, gain }), 1)[0], target)
  close(levels(mixSound(b, m, sound), 1)[0], 1)
})

test("levels include the last sample, negative peaks and either channel, with no phase cancellation", () => {
  const b = source(5, 2)
  assert.equal(peakGain(b), 1)
  b.getChannelData(1)[0] = 0.125
  assert.equal(peakGain(b), 2)
  b.getChannelData(0)[0] = -0.125
  b.getChannelData(1)[4] = -1.25
  assert.deepEqual(levels(b, 3), [0.125, 0, 1])
  assert.deepEqual(levels(b, 0), [])
  assert.equal(levels(b, 12).length, 12)
  close(peakGain(b), 10 ** (-1 / 20) / 1.25)
})

test("silences stay in source milliseconds, protecting transients, short gaps and wholly quiet files", () => {
  const b = source(32000, 2)
  assert.deepEqual(silences(b), [])
  b.getChannelData(0).fill(0.02, 8000, 12000)
  b.getChannelData(1)[16000] = -0.3
  b.getChannelData(1).fill(-0.1, 19200, 24000)
  assert.deepEqual(silences(b), [
    { startMs: 0, endMs: 1000 }, { startMs: 1500, endMs: 2000 }, { startMs: 3000, endMs: 4000 },
  ])
})

test("WAV encodes interleaved little-endian PCM with saturated endpoints", async () => {
  const b = source(2, 2)
  b.getChannelData(0).set([-1.5, 0.5])
  b.getChannelData(1).set([1.5, -0.5])
  const file = wav(b)
  assert.equal(file.type, "audio/wav")
  const bytes = Buffer.from(await file.arrayBuffer())
  assert.equal(bytes.length, 52)
  assert.equal(bytes.toString("ascii", 0, 4), "RIFF")
  assert.equal(bytes.readUInt32LE(4), 44)
  assert.equal(bytes.toString("ascii", 8, 16), "WAVEfmt ")
  assert.equal(bytes.readUInt16LE(22), 2)
  assert.equal(bytes.readUInt32LE(24), 8000)
  assert.equal(bytes.readUInt32LE(28), 32000)
  assert.equal(bytes.readUInt16LE(32), 4)
  assert.equal(bytes.readUInt16LE(34), 16)
  assert.equal(bytes.readUInt32LE(40), 8)
  assert.deepEqual([44, 46, 48, 50].map(i => bytes.readInt16LE(i)), [-32768, 32767, 16384, -16384])
})
