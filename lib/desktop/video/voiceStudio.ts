import { MixError } from "./error.ts"
/** Replayable, planar PCM source. Compatible with planSound, including its zero-filled gaps. */
export type VoiceSource = {
  length: number
  sampleRate: number
  numberOfChannels: number
  write(start: number, output: Float32Array[]): void
}

type VoiceOptions = {
  /** 80 Hz high-pass and a gentle +2.5 dB presence boost at 3.2 kHz. */
  eq?: boolean
  /** Stereo-linked peak threshold in dBFS, or false for no noise gate. */
  gateThresholdDb?: number | false
  /** Integrated loudness of the entire edit. The sample ceiling also applies in manual mode. */
  targetLufs?: number | false
}

type VoicePlan = VoiceSource & {
  highest: number
  stats: {
    beforeGainLufs: number | null
    outputLufs: number | null
    gainDb: number
    targetLufs: number | false
    limit: "sample-peak" | "max-boost" | "gate-closed" | "unmeasurable" | null
  }
}

const rate = 48_000
const packet = 1024
const hop = rate / 10
const dbGain = (db: number) => 10 ** (db / 20)
const ceiling = dbGain(-1)
const maxBoost = dbGain(18)

function requireVoice(ok: unknown, detail: string): asserts ok {
  if (!ok) throw new MixError("voice_" + detail)
}

// Transposed direct form II, with independent state per stage and channel.
class Biquad {
  private readonly b0: number
  private readonly b1: number
  private readonly b2: number
  private readonly a1: number
  private readonly a2: number
  private z1 = 0
  private z2 = 0

  constructor(b0: number, b1: number, b2: number, a1: number, a2: number) {
    this.b0 = b0
    this.b1 = b1
    this.b2 = b2
    this.a1 = a1
    this.a2 = a2
  }

  tick(x: number) {
    // Drop vanishing filter tails before long stretches of digital silence.
    if (x === 0 && Math.abs(this.z1) < 1e-30 && Math.abs(this.z2) < 1e-30) return 0
    const y = this.b0 * x + this.z1
    this.z1 = this.b1 * x - this.a1 * y + this.z2
    this.z2 = this.b2 * x - this.a2 * y
    return y
  }
}

function voiceEq() {
  const low = 2 * Math.PI * 80 / rate
  const c = Math.cos(low), a = Math.sin(low) / Math.SQRT2
  const b = (1 + c) / (2 * (1 + a))
  const highPass = new Biquad(b, -2 * b, b, -2 * c / (1 + a), (1 - a) / (1 + a))
  const mid = 2 * Math.PI * 3200 / rate
  const amp = 10 ** (2.5 / 40), alpha = Math.sin(mid) / (2 * 0.85)
  const d = 1 + alpha / amp, pole = -2 * Math.cos(mid) / d
  const presence = new Biquad((1 + alpha * amp) / d, pole, (1 - alpha * amp) / d, pole, (1 - alpha / amp) / d)
  return (x: number) => presence.tick(highPass.tick(x))
}

// ITU-R BS.1770 K weighting at 48 kHz. These stages are for metering only.
function weighting() {
  const shelf = new Biquad(1.53512485958697, -2.69169618940638, 1.19839281085285, -1.69065929318241, 0.73248077421585)
  const rlb = new Biquad(1, -2, 1, -1.99004745483398, 0.99007225036621)
  return (x: number) => rlb.tick(shelf.tick(x))
}

// Sum channel powers (unit weights for L/R). Store one energy per complete 400 ms
// window with 75% overlap. Keep partial tails out of the integrated measurement.
function meter(length: number, stereo: boolean) {
  const left = weighting(), right = stereo ? weighting() : undefined
  const energies = new Float64Array(Math.max(0, Math.floor(length / hop) - 3))
  const ring = new Float64Array(4)
  let index = 0, count = 0, energy = 0
  function add(l: number, r: number) {
    const x = left(l), y = right ? right(r) : 0
    energy += x * x + y * y
    if (++count < hop) return
    ring[index % 4] = energy
    if (index >= 3) energies[index - 3] = (ring[0] + ring[1] + ring[2] + ring[3]) / (4 * hop)
    index++
    count = energy = 0
  }
  function meanAbove(threshold: number) {
    let sum = 0, n = 0
    for (const value of energies) {
      if (value > threshold) { sum += value; n++ }
    }
    return n ? sum / n : 0
  }
  function integrated(gain: number) {
    const power = gain * gain
    const absolute = 10 ** ((-70 + 0.691) / 10) / power
    const relative = meanAbove(absolute) / 10
    const mean = meanAbove(Math.max(absolute, relative))
    return mean ? -0.691 + 10 * Math.log10(mean * power) : null
  }
  return { add, integrated }
}

// Use one gain envelope for both channels. A 6 dB hysteresis and 120 ms hold
// keep the gate open across zero crossings and short gaps within syllables.
function processor(eq: boolean, gate: number | false, stereo: boolean) {
  const left = eq ? voiceEq() : undefined, right = eq && stereo ? voiceEq() : undefined
  const open = gate === false ? 0 : dbGain(gate), close = open * dbGain(-6)
  const floor = dbGain(-24)
  const attack = 1 - Math.exp(-1 / (rate * 0.002)), release = 1 - Math.exp(-1 / (rate * 0.080))
  let envelope = gate === false ? 1 : floor
  let hold = 0, opened = gate === false, peak = 0
  function process(data: Float32Array[], n: number, gain: number, analysis?: ReturnType<typeof meter>) {
    const l = data[0], r = data[1]
    for (let i = 0; i < n; i++) {
      const x = left ? left(l[i]) : l[i]
      const y = right ? right(r[i]) : stereo ? r[i] : 0
      requireVoice(Number.isFinite(x) && Number.isFinite(y), "sample")
      if (gate !== false) {
        const level = Math.max(Math.abs(x), Math.abs(y))
        if (level >= (hold ? close : open)) { hold = rate * 0.12; opened = true }
        else if (hold) hold--
        envelope += hold ? (1 - envelope) * attack : (floor - envelope) * release
      }
      const a = Math.fround(x * envelope), b = Math.fround(y * envelope)
      if (analysis) {
        peak = Math.max(peak, Math.abs(a), Math.abs(b))
        analysis.add(a, b)
      } else {
        l[i] = a * gain
        if (stereo) r[i] = b * gain
      }
    }
  }
  return { process, get peak() { return peak }, get opened() { return opened } }
}

/** Two passes over immutable PCM. Analyze once, then write consecutive blocks from zero.
 * Starting again at zero resets the filters. An incomplete final packet is padded with silence.
 * Run in the audio worker. The returned plan retains its source until encoding is complete.
 */
export async function prepareVoiceStudio(source: VoiceSource, options: VoiceOptions = {},
  signal?: AbortSignal): Promise<VoicePlan> {
  signal?.throwIfAborted()
  const { length, sampleRate, numberOfChannels } = source
  const { eq = true, gateThresholdDb = -50, targetLufs = -14 } = options
  requireVoice(sampleRate === rate && (numberOfChannels === 1 || numberOfChannels === 2), "layout")
  requireVoice(Number.isSafeInteger(length) && length > 0 && length <= 300 * rate, "length")
  requireVoice(typeof eq === "boolean" && (gateThresholdDb === false ||
    (Number.isFinite(gateThresholdDb) && gateThresholdDb >= -80 && gateThresholdDb <= -10)), "gate")
  requireVoice(targetLufs === false || (Number.isFinite(targetLufs) && targetLufs >= -36 && targetLufs <= -9), "target")
  const stereo = numberOfChannels === 2
  const analysis = meter(length, stereo)
  const scan = processor(eq, gateThresholdDb, stereo)
  const scratch = Array.from({ length: numberOfChannels }, () => new Float32Array(packet))
  let yieldAt = performance.now() + 16
  for (let start = 0; start < length; start += packet) {
    signal?.throwIfAborted()
    for (const channel of scratch) channel.fill(0)
    source.write(start, scratch)
    scan.process(scratch, Math.min(packet, length - start), 1, analysis)
    if (performance.now() >= yieldAt) {
      await new Promise<void>(resolve => setTimeout(resolve, 0))
      yieldAt = performance.now() + 16
    }
  }
  signal?.throwIfAborted()
  const before = analysis.integrated(1)
  let gain = 1
  let limit: VoicePlan["stats"]["limit"] = null
  if (targetLufs !== false) {
    if (!scan.opened) limit = "gate-closed"
    else if (before === null) limit = "unmeasurable"
    else {
      gain = dbGain(targetLufs - before)
      if (gain > maxBoost) { gain = maxBoost; limit = "max-boost" }
    }
  }
  if (scan.peak * gain > ceiling) { gain = ceiling / scan.peak; limit = "sample-peak" }
  const stats = { beforeGainLufs: before, outputLufs: analysis.integrated(gain), gainDb: 20 * Math.log10(gain),
    targetLufs, limit }
  let cursor = 0
  let render = processor(eq, gateThresholdDb, stereo)
  return {
    length, sampleRate, numberOfChannels, highest: scan.peak * gain, stats,
    write(start, output) {
      signal?.throwIfAborted()
      requireVoice((start === cursor || start === 0) && start < length, "order")
      const n = output[0]?.length
      requireVoice(output.length === numberOfChannels && n > 0 &&
        output.every(channel => channel instanceof Float32Array && channel.length === n), "output")
      if (start === 0) render = processor(eq, gateThresholdDb, stereo)
      for (const channel of output) channel.fill(0)
      source.write(start, output)
      const used = Math.min(n, length - start)
      render.process(output, used, gain)
      if (used < n) for (const channel of output) channel.fill(0, used)
      cursor = start + used
    },
  }
}
