import assert from "node:assert/strict"
import test from "node:test"
import { prepareVoiceStudio, type VoiceSource } from "../../lib/desktop/video/voiceStudio.ts"
import { planSound, wav } from "../../app/studio/_components/video/audio/engine.ts"
import { changeVoice, voiceEnabled, voiceMix } from "../../app/studio/_components/video/audio/voiceMix.ts"
import { apply, init, redo, undo } from "../../lib/desktop/video/model.ts"

const rate = 48_000
const dry = { eq: false, gateThresholdDb: false, targetLufs: false } as const
const tone = (i: number, hz = 997, amplitude = 0.1) => amplitude * Math.sin(2 * Math.PI * hz * i / rate)
function source(length: number, sample: (i: number, ch: number) => number, numberOfChannels = 1): VoiceSource {
  return { length, sampleRate: rate, numberOfChannels, write(start, output) {
    for (let ch = 0; ch < numberOfChannels; ch++) {
      for (let i = 0; i < Math.min(output[ch].length, length - start); i++) output[ch][i] = sample(start + i, ch)
    }
  } }
}

function collect(plan: VoiceSource, size: number) {
  const pcm = Array.from({ length: plan.numberOfChannels }, () => new Float32Array(plan.length))
  const blocks = pcm.map(() => new Float32Array(size))
  for (let i = 0; i < plan.length; i += size) {
    for (const data of blocks) data.fill(NaN)
    plan.write(i, blocks)
    const n = Math.min(size, plan.length - i)
    for (let ch = 0; ch < blocks.length; ch++) {
      pcm[ch].set(blocks[ch].subarray(0, n), i)
      assert.ok(blocks[ch].subarray(n).every(x => x === 0))
    }
  }
  return pcm
}

function near(value: number | null, expected: number, tolerance = 0.01) {
  assert.ok(value !== null && Math.abs(value - expected) < tolerance, String(value) + " vs " + expected)
}

test("K weighting agrees with steady-state transfer magnitudes and sums stereo power", async () => {
  // Analytic response at -20 dBFS peak, calculated in the frequency domain at 48 kHz.
  for (const [hz, expected] of [[50, -27.63535], [997, -23.01029], [3200, -19.84154], [10000, -19.65942]]) {
    const plan = await prepareVoiceStudio(source(2 * rate, i => tone(i, hz)), dry)
    near(plan.stats.beforeGainLufs, expected)
    near(plan.stats.outputLufs, expected)
    assert.equal(plan.stats.gainDb, 0)
  }
  const stereo = await prepareVoiceStudio(source(rate, (i, ch) => tone(i) * (ch ? -1 : 1), 2), dry)
  near(stereo.stats.outputLufs, -20)
})

test("400 ms windows, 100 ms hop, absolute and relative loudness gates", async () => {
  const tooShort = await prepareVoiceStudio(source(19199, i => tone(i)), { ...dry, targetLufs: -14 })
  assert.equal(tooShort.stats.beforeGainLufs, null)
  assert.equal(tooShort.stats.limit, "unmeasurable")
  assert.equal(tooShort.stats.gainDb, 0)
  const exact = await prepareVoiceStudio(source(19200, i => tone(i, 1000)), dry)
  near(exact.stats.outputLufs, -23.0036)
  const below = await prepareVoiceStudio(source(rate, i => tone(i, 1000, 0.0002)), dry)
  assert.equal(below.stats.outputLufs, null)
  const above = await prepareVoiceStudio(source(rate, i => tone(i, 1000, 0.0005)), dry)
  near(above.stats.outputLufs, -23.0036 + 20 * Math.log10(0.0005 / 0.1))
  // 800 ms loud then 2200 ms at -40 dB relative. Five full and three
  // transition windows survive. The quiet-only windows must be excluded.
  const stepped = await prepareVoiceStudio(source(3 * rate, i => tone(i, 1000, i < 38400 ? 0.1 : 0.001)), dry)
  near(stepped.stats.outputLufs, -23.0036 + 10 * Math.log10(6.5 / 8))
})

test("the actual output of an edited plan reaches -14 LUFS and is invariant to packet boundaries and restart", async () => {
  const input = Float32Array.from({ length: rate * 2 }, (_, i) => tone(i, 350) + tone(i, 2400, 0.025))
  const copy = input.slice()
  const m = apply(init(2000, "youtube"), [{ type: "cut", startMs: 503, endMs: 922 }], "Cut").present
  const mix = planSound([input], rate, m, { gain: 1, fadeInMs: 120, fadeOutMs: 271 })
  const voice = await prepareVoiceStudio(mix)
  const compatible: ReturnType<typeof planSound> = voice
  assert.equal(compatible.length, 1581 * 48)
  assert.equal(voice.stats.limit, null)
  near(voice.stats.outputLufs, -14)
  const [pcm] = collect(voice, 1024)
  assert.deepEqual(collect(voice, 137)[0], pcm)
  const measured = await prepareVoiceStudio(source(pcm.length, i => pcm[i]), dry)
  near(measured.stats.beforeGainLufs, -14, 0.001)
  assert.deepEqual(input, copy)
})

test("EQ attenuates rumble and gently lifts presence independently of normalization", async () => {
  for (const [hz, low, high] of [[20, -25, -23], [3200, 2.4, 2.6]]) {
    const plan = await prepareVoiceStudio(source(rate, i => tone(i, hz)), { ...dry, eq: true })
    const [samples] = collect(plan, 257)
    let energy = 0
    for (let i = rate / 2; i < rate; i++) energy += samples[i] ** 2
    const db = 10 * Math.log10(energy / (rate / 2) / 0.005)
    assert.ok(db > low && db < high, String(db))
  }
})

test("linked gate lowers quiet passages, holds syllables, preserves stereo balance and never boosts a closed gate", async () => {
  const quiet = await prepareVoiceStudio(source(rate, i => tone(i, 1000, 0.002)), { eq: false })
  assert.equal(quiet.stats.limit, "gate-closed")
  assert.equal(quiet.stats.gainDb, 0)
  const [noise] = collect(quiet, 512)
  near(20 * Math.log10(noise[12] / 0.002), -24)
  const linked = await prepareVoiceStudio(source(rate, (i, ch) => ch ? 0.001 : i < 4800 ? 0.05 : 0, 2),
    { eq: false, targetLufs: false })
  const [left, right] = collect(linked, 317)
  near(left[2000] / right[2000], 50)
  near(right[9400], 0.001, 0.000001)
  assert.ok(right[rate - 1] < 0.00007)
  assert.ok(right[0] < right[96] && right[96] < right[480])
})

test("silence is silent, boosts are bounded and peak-limited speech reports its actual loudness", async () => {
  const silence = await prepareVoiceStudio(source(rate, () => 0))
  assert.equal(silence.stats.outputLufs, null)
  assert.equal(silence.stats.gainDb, 0)
  assert.ok(collect(silence, 1024)[0].every(x => x === 0))
  const soft = await prepareVoiceStudio(source(rate, i => tone(i, 997, 0.002)), { ...dry, targetLufs: -14 })
  assert.equal(soft.stats.limit, "max-boost")
  near(soft.stats.gainDb, 18)
  const transient = await prepareVoiceStudio(source(rate, i => i === 1000 ? 1 : tone(i, 997, 0.05)),
    { ...dry, targetLufs: -14 })
  assert.equal(transient.stats.limit, "sample-peak")
  near(transient.stats.gainDb, -1)
  assert.ok(transient.stats.outputLufs! < -14)
  const [samples] = collect(transient, 1024)
  near(Math.max(...samples.subarray(0, 1024)), 10 ** (-1 / 20), 1e-6)
})

test("invalid settings, malformed PCM, discontinuous writes and cancellation fail explicitly", async () => {
  const src = source(rate, i => tone(i))
  for (const override of [{ numberOfChannels: 3 }, { sampleRate: 44100 }, { length: 0 }, { length: 300 * rate + 1 }]) {
    await assert.rejects(prepareVoiceStudio({ ...src, ...override }), /voice_/)
  }
  await assert.rejects(prepareVoiceStudio(src, { gateThresholdDb: 0 }), /voice_gate/)
  await assert.rejects(prepareVoiceStudio(src, { targetLufs: NaN }), /voice_target/)
  await assert.rejects(prepareVoiceStudio(source(rate, () => Infinity)), /voice_sample/)
  const controller = new AbortController()
  let reads = 0
  await assert.rejects(prepareVoiceStudio({ ...src, write() { reads++; controller.abort() } }, {}, controller.signal),
    { name: "AbortError" })
  assert.equal(reads, 1)
  const render = new AbortController()
  const plan = await prepareVoiceStudio(src, {}, render.signal)
  assert.throws(() => plan.write(42, [new Float32Array(2)]), /voice_order/)
  assert.throws(() => plan.write(0, []), /voice_output/)
  render.abort()
  assert.throws(() => plan.write(0, [new Float32Array(2)]), { name: "AbortError" })
})

test("five-minute stereo scan reuses one scratch packet, with no full-length PCM allocation by the source", async () => {
  const buffers = new Set<Float32Array>()
  let reads = 0
  const plan = await prepareVoiceStudio({
    length: 300 * rate, sampleRate: rate, numberOfChannels: 2,
    write(start, output) {
      assert.equal(start, reads++ * 1024)
      for (const channel of output) {
        assert.equal(channel.length, 1024)
        buffers.add(channel)
        channel[0] = 0.05
      }
    },
  })
  assert.equal(reads, 14063)
  assert.equal(buffers.size, 2)
  assert.equal(plan.length, 14_400_000)
  assert.ok(Number.isFinite(plan.stats.outputLufs))
})

test("AudioDesk shares one history across voice, cuts, ordinary sound changes, reset and branch edits", () => {
  const start = init(2500, "youtube")
  const enabled = changeVoice(start, true)
  assert.equal(enabled.past.length, 1)
  assert.equal(changeVoice(enabled, true), enabled)
  assert.equal(voiceEnabled(undo(enabled).present), false)
  assert.equal(voiceEnabled(redo(undo(enabled)).present), true)
  const edited = apply(enabled, [
    { type: "cut", startMs: 200, endMs: 550 },
    { type: "sound", sound: { gain: 0.6, fadeInMs: 100, fadeOutMs: 125 } },
  ], "Montage")
  assert.ok(voiceEnabled(edited.present))
  const reset = changeVoice(edited, false, "Reset")
  assert.equal(voiceEnabled(reset.present), false)
  assert.equal(reset.present.sound, undefined)
  assert.deepEqual(reset.present.segments, edited.present.segments)
  const restored = undo(reset)
  assert.deepEqual(restored.present, edited.present)
  const manual = changeVoice(restored, false)
  assert.equal(manual.future.length, 0)
  assert.deepEqual(manual.present.sound, edited.present.sound)
  assert.deepEqual(undo(undo(manual)).present, enabled.present)
  assert.deepEqual(undo(undo(undo(manual))).present, start.present)
})

test("AudioDesk WAV uses the preview samples after cuts, fades, manual attenuation and mute", async t => {
  const old = Object.getOwnPropertyDescriptor(globalThis, "AudioBuffer")
  class TestBuffer {
    channels: Float32Array[]
    numberOfChannels: number
    length: number
    sampleRate: number
    constructor({ numberOfChannels = 1, length, sampleRate }: AudioBufferOptions) {
      this.numberOfChannels = numberOfChannels
      this.length = length
      this.sampleRate = sampleRate
      this.channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length))
    }
    getChannelData(ch: number) { return this.channels[ch] }
  }
  Object.defineProperty(globalThis, "AudioBuffer", { configurable: true, value: TestBuffer })
  t.after(() => {
    if (old) Object.defineProperty(globalThis, "AudioBuffer", old)
    else Reflect.deleteProperty(globalThis, "AudioBuffer")
  })
  const clip = new AudioBuffer({ numberOfChannels: 1, length: 2 * rate, sampleRate: rate })
  const samples = Float32Array.from({ length: clip.length }, (_, i) => tone(i, 440))
  clip.getChannelData(0).set(samples)
  const m = apply(init(2000, "youtube"), [{ type: "cut", startMs: 800, endMs: 1020 }], "Cut").present
  const render = (gain: number, signal = new AbortController().signal) =>
    voiceMix(clip, m, { gain, fadeInMs: 80, fadeOutMs: 200 }, signal)
  const full = await render(1)
  const half = await render(0.5)
  near(full.lufs, -14)
  near(half.lufs, -20.0206)
  const pcm = half.buffer.getChannelData(0), original = full.buffer.getChannelData(0)
  assert.equal(pcm.length, 1780 * 48)
  const encoded = new DataView(await wav(half.buffer).arrayBuffer())
  for (let i = 0; i < pcm.length; i++) {
    assert.equal(pcm[i], original[i] / 2)
    assert.equal(encoded.getInt16(44 + 2 * i, true), Math.round(pcm[i] * (pcm[i] < 0 ? 32768 : 32767)) || 0)
  }
  assert.ok((await render(0)).buffer.getChannelData(0).every(x => x === 0))
  assert.deepEqual(clip.getChannelData(0), samples)
  await assert.rejects(render(1, AbortSignal.abort()), { name: "AbortError" })
})
