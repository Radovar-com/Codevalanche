import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { planSound, streamSound } from "../../app/studio/_components/video/audio/engine.ts"
import { createLimiter } from "../../app/studio/_components/video/audio/limiter.ts"
import { aacPcm, pcmBlock, wholePcm } from "../../app/studio/_components/video/audio/pcm.ts"
import { mixBeds } from "../../app/studio/_components/video/layerOutput.ts"
import { makeLayer, place, type Layer } from "../../app/studio/_components/video/layerState.ts"
import { muxMp4, SampleStore } from "../../app/studio/_components/video/mp4.ts"
import { apply, init } from "../../lib/desktop/video/model.ts"

const ceiling = 10 ** (-1 / 20)
const signal = () => new AbortController().signal
const noise = (length: number, seed: number) => Float32Array.from({ length }, (_, i) => Math.sin(i * seed) * .7)

test("sound read a stretch at a time is the same as sound held whole, through cuts, a move and fades", async () => {
  const channels = [noise(48 * 9000, .37), noise(48 * 9000, .11)]
  const cut = apply(init(10_000, "youtube"), [
    { type: "split", id: "s0", atMs: 2500 }, { type: "split", id: "s0", atMs: 1200 },
  ], "split").present
  const montage = { ...cut, segments: [cut.segments[2], cut.segments[0]] }
  const sound = { gain: 2, fadeInMs: 700, fadeOutMs: 900 }
  const whole = planSound(channels, 48_000, montage, sound)
  const write = await streamSound(wholePcm(channels), montage, sound, signal())
  for (let at = 0; at < whole.length; at += pcmBlock) {
    const count = Math.min(pcmBlock, whole.length - at)
    const expected = [new Float32Array(count), new Float32Array(count)], actual = [new Float32Array(count), new Float32Array(count)]
    whole.write(at, expected)
    await write(at, actual)
    assert.deepEqual(actual, expected)
  }
})

// Each packet carries its own number. A decoded frame holds that number, plus an echo of the
// previous packet, so a wrong position or a missing warm-up shows in the samples.
function decoder(t: TestContext, options: { frames?: number, failAt?: number, sample?: (at: number) => number } = {}) {
  const log = { open: 0, configured: 0, decoded: 0 }
  class Decoder {
    static async isConfigSupported(config: AudioDecoderConfig) { return { supported: true, config } }
    state = "unconfigured"
    previous = 0
    init: AudioDecoderInit
    constructor(init: AudioDecoderInit) { this.init = init }
    configure() { this.state = "configured"; log.open++; log.configured++ }
    decode({ timestamp, data }: { timestamp: number, data: Uint8Array }) {
      const value = data[0] * 256 + data[1], echo = this.previous
      this.previous = value
      log.decoded++
      queueMicrotask(() => {
        if (this.state === "closed") return
        if (value === options.failAt) { this.init.error(new DOMException("bad packet", "EncodingError")); return }
        this.init.output({ timestamp, numberOfFrames: options.frames ?? 1024, sampleRate: 48_000, numberOfChannels: 1, close() {},
          copyTo(plane: Float32Array) { plane.forEach((_, i) => { plane[i] = options.sample?.(value * 1024 + i) ?? value * 1024 + i + echo / 65536 }) } } as unknown as AudioData)
      })
    }
    async flush() {}
    close() { this.state = "closed"; log.open-- }
  }
  class Chunk { constructor(init: object) { Object.assign(this, init) } }
  for (const [name, value] of Object.entries({ AudioDecoder: Decoder, EncodedAudioChunk: Chunk })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, value })
    t.after(() => { if (previous) Object.defineProperty(globalThis, name, previous); else Reflect.deleteProperty(globalThis, name) })
  }
  return log
}

function movie(packets: number, skip: number) {
  const frames = new SampleStore(), samples = new SampleStore()
  frames.add(new Uint8Array([0, 0, 0, 1, 9]), true, (packets * 1024 - skip) * 90 / 48)
  for (let i = 0; i < packets; i++) samples.add(new Uint8Array([i >> 8, i & 255, 7]), true, 1024)
  const blob = muxMp4({ width: 64, height: 64, avcC: new Uint8Array([1, 66, 224, 40, 255, 225, 0, 0]), frames,
    audio: { channels: 1, asc: new Uint8Array([0x11, 0x88]), samples, skip } })
  return new File([blob], "sound.mp4", { type: "video/mp4" })
}
const sample = (frame: number) => {
  const packet = Math.floor(frame / 1024)
  return Math.fround(packet * 1024 + frame % 1024 + Math.max(0, packet - 1) / 65536)
}

test("AAC is decoded on demand: right samples in order and after jumps, and few packets at a time", async t => {
  const log = decoder(t)
  const pcm = await aacPcm(movie(400, 1024), signal())
  assert.equal(log.configured, 0)
  assert.equal(pcm.length, 399 * 1024)
  const check = async (from: number, count: number) => {
    const [data] = await pcm.read(from, count)
    assert.equal(data.length, count)
    for (const i of [0, 1, Math.floor(count / 2), count - 1]) {
      assert.equal(data[i], from + i < pcm.length ? sample(from + i + 1024) : 0, `sample ${from + i}`)
    }
  }
  await check(0, 5000)
  assert.ok(log.decoded < 40, "only a little beyond what was asked for")
  await check(5000, 5000)
  await check(9999, 5000)
  assert.equal(log.configured, 1, "a sequential read keeps its decoder")
  await check(300_000, 3000)
  await check(2000, 3000)
  assert.equal(log.configured, 3)
  assert.equal(log.open, 1)
  await check(pcm.length - 100, 300)
  pcm.close()
  assert.equal(log.open, 0)
})

test("an unexpected frame size, a broken packet or a cancelled export ends the read and closes the decoder", async t => {
  await t.test("frame size", async t => {
    decoder(t, { frames: 2048 })
    await assert.rejects((await aacPcm(movie(60, 0), signal())).read(0, 100), /audio_format/)
  })
  await t.test("broken packet", async t => {
    decoder(t, { failAt: 50 })
    const pcm = await aacPcm(movie(200, 0), signal())
    await pcm.read(0, 100)
    await assert.rejects(pcm.read(48 * 1024, 5000), { name: "EncodingError" })
  })
  await t.test("cancel", async t => {
    const log = decoder(t), task = new AbortController()
    const pcm = await aacPcm(movie(200, 0), task.signal)
    await pcm.read(0, 100)
    task.abort()
    assert.equal(log.open, 0)
    await assert.rejects(pcm.read(100, 100), { name: "AbortError" })
  })
})

const bed = (montageMs: number, file: File, gain = 100): Layer => ({ ...makeLayer(montageMs, 0, ""), kind: "audio", sound: true,
  file, gain, length: montageMs, limit: montageMs })

test("a loud sum of tracks is turned down, not flattened, and stays under the ceiling across blocks", async t => {
  const packets = 141, ms = 3000
  // Every track is the same 440 Hz tone, so the right result is that tone at a lower level.
  const tone = (i: number) => Math.sin(i * 2 * Math.PI * 440 / 48_000)
  decoder(t, { sample: tone })
  const file = movie(packets, 0), base = init(ms, "youtube")
  const mix = async (beds: Layer[], silent = false) => {
    const mixed = await mixBeds(file, place(base, beds, "Sounds").present, silent, "packets", [], signal())
    assert.ok(mixed)
    const out = new Float32Array(mixed.length)
    for (let at = 0; at < mixed.length; at += pcmBlock) {
      await mixed.load(at)
      const count = Math.min(pcmBlock, mixed.length - at)
      mixed.write(at, [out.subarray(at, at + count), new Float32Array(count)])
    }
    return out
  }
  const loud = await mix([bed(ms, file), bed(ms, file)])
  assert.ok(loud.every(Number.isFinite))
  const highest = loud.reduce((high, v) => Math.max(high, Math.abs(v)), 0)
  assert.ok(highest <= ceiling + 1e-6 && highest > .8, `peak ${highest}`)
  // What is left after taking the tone away is distortion.
  const from = 48_000, to = 96_000
  let dot = 0, power = 0, left = 0
  for (let i = from; i < to; i++) { dot += loud[i] * tone(i); power += tone(i) ** 2 }
  const level = dot / power
  for (let i = from; i < to; i++) left += (loud[i] - level * tone(i)) ** 2
  const distortion = Math.sqrt(left / power) / level
  assert.ok(distortion < .02, `distortion ${distortion}`)

  const quiet = await mix([bed(ms, file, 20)], true)
  for (const i of [0, 1000, pcmBlock - 1, pcmBlock, 100_000]) assert.equal(quiet[i], Math.fround(Math.fround(tone(i)) * .2))
})

test("a sudden peak is met before it comes and the level returns gently", () => {
  const data = new Float32Array(48_000).fill(.4)
  data[24_000] = -3
  const left = data.slice(), right = data.map(v => v / 2)
  createLimiter()([left, right], data.length)
  assert.ok(left.every(v => Math.abs(v) <= ceiling + 1e-6))
  assert.deepEqual(left.slice(0, 23_000), data.slice(0, 23_000))
  let jump = 0
  for (let i = 1; i < data.length; i++) if (i !== 24_000 && i !== 24_001) jump = Math.max(jump, Math.abs(left[i] - left[i - 1]))
  assert.ok(jump < .002, `step ${jump}`)
  assert.ok(left[47_999] > .38)
  // Both sides move together, so the sound does not wander.
  for (let i = 0; i < data.length; i += 97) assert.ok(Math.abs(left[i] - 2 * right[i]) < 1e-6)
})
