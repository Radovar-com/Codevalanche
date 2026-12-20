import type { CodevalancheVoiceFrame } from "./codevalancheVoiceAudioFrames.ts"

const FRAME = 320
const WINDOW = 3 * FRAME
const SAMPLE_STEP = 8

/** Least-squares fit of three adjacent render samples. Fractional delay and the 48→16 kHz
 * interpolation phase can span neighbouring samples. The symmetric normal matrix fits in six
 * scalars and a small ridge keeps almost-silent or single-frequency windows well conditioned. */
function fitRenderPath(mic: Float32Array, output: Float32Array, start: number) {
  let aa = 0, ab = 0, ac = 0, bb = 0, bc = 0, cc = 0
  let micA = 0, micB = 0, micC = 0, micPower = 0
  for (let i = 0; i < WINDOW; i += 3) {
    const a = output[start + i - 1]!
    const b = output[start + i]!
    const c = output[start + i + 1]!
    const sample = mic[i]!
    aa += a * a
    ab += a * b
    ac += a * c
    bb += b * b
    bc += b * c
    cc += c * c
    micA += sample * a
    micB += sample * b
    micC += sample * c
    micPower += sample * sample
  }
  const ridge = Math.max(1e-12, (aa + bb + cc) * 0.00002)
  aa += ridge
  bb += ridge
  cc += ridge
  const invAA = bb * cc - bc * bc
  const invAB = ac * bc - ab * cc
  const invAC = ab * bc - ac * bb
  const invBB = aa * cc - ac * ac
  const invBC = ab * ac - aa * bc
  const invCC = aa * bb - ab * ab
  const determinant = aa * invAA + ab * invAB + ac * invAC
  if (determinant < 1e-22 || micPower < 1e-10) return
  const earlier = (invAA * micA + invAB * micB + invAC * micC) / determinant
  const center = (invAB * micA + invBB * micB + invBC * micC) / determinant
  const later = (invAC * micA + invBC * micB + invCC * micC) / determinant
  const unexplained = Math.max(0, 1 - (earlier * micA + center * micB + later * micC) / micPower)
  return { earlier, center, later, unexplained, micPower }
}

/**
 * A single, stable loudspeaker path can be subtracted from the actual mic PCM. Calibrate only
 * when both the full-band fine structure and amplitude identify the rendered sound on its own.
 * More complex rooms stay with the existing multi-reflection matcher.
 */
export class CodevalancheVoiceEchoResidual {
  private readonly predicted = new Float32Array(FRAME)
  private readonly mic = new Float32Array(WINDOW)
  private readonly whitened = new Float32Array(WINDOW / SAMPLE_STEP)
  private readonly render = new Float32Array(8960)
  private delay: number | null = null
  private earlier = 0
  private pathAge = Infinity
  private direct = 0
  private adjacent = 0
  private clearFrames = 0
  private calibratedGain = 0
  private frames = 0

  reset() {
    this.frames = 0
    this.pathAge = Infinity
    this.clearFrames = 0
    this.calibratedGain = 0
    this.delay = null
    this.mic.fill(0)
  }

  observe(frame: CodevalancheVoiceFrame, output: Float32Array, clockAdjustment: number, coarseDelay: number | null) {
    this.pathAge++
    const samples = frame.samples, size = Math.min(output.length, this.render.length)
    this.mic.copyWithin(0, FRAME)
    for (let i = 0; i < FRAME; i++) this.mic[WINDOW - FRAME + i] = samples[i]! / 32768
    if (this.delay !== null) this.delay += clockAdjustment
    if (++this.frames < 3 || size < WINDOW + 2 || (coarseDelay === null && this.delay === null)) return
    const base = output.length - size
    let energy = 0
    for (let i = 0, j = 3; i < this.whitened.length; i++, j += SAMPLE_STEP) {
      const value = this.mic[j]! - 0.87 * this.mic[j - 1]!
      this.whitened[i] = value
      energy += value * value
    }
    if (energy < 1e-8) return
    for (let i = 1; i < size; i++) this.render[i] = output[base + i]! - 0.87 * output[base + i - 1]!
    let best = 0, delay = 0
    const search = (center: number, radius: number) => {
      const lo = Math.max(0, Math.floor(center - radius)), hi = Math.min(size - WINDOW - 2, Math.ceil(center + radius))
      for (let d = lo; d <= hi; d++) {
        let dot = 0, power = 0
        for (let j = 0, k = size - WINDOW - d + 3; j < this.whitened.length; j++, k += SAMPLE_STEP) {
          const value = this.render[k]!
          dot += this.whitened[j]! * value
          power += value * value
        }
        if (power > 1e-9 && dot * dot > best * power) { best = dot * dot / power; delay = d }
      }
    }
    if (this.delay !== null) search(this.delay, 24)
    if (coarseDelay !== null && (best < energy * .94 || this.delay === null)) search(coarseDelay, 112)
    // Correlating fine structure near the current lag resolves competing pitch periods.
    const coherence = best / energy
    if (this.delay === null && coherence < .76) return
    if (coherence > .60) this.delay = delay
    if (this.delay === null) return
    const at = Math.min(output.length - WINDOW - 1, output.length - WINDOW - Math.round(this.delay))
    if (at < 1 || at + WINDOW >= output.length) return
    const fit = fitRenderPath(this.mic, output, at)
    if (!fit) return
    const { earlier, center, later, unexplained, micPower } = fit
    const transfer = earlier + center + later
    const sameGain = this.clearFrames === 0 || Math.abs(transfer - this.calibratedGain) <= .18 * Math.abs(this.calibratedGain)
    // Certify an audible transfer across at least 240 ms. A changed route has to earn the same evidence.
    if (coherence > .88 && unexplained < .0025 && micPower > .002 && Number.isFinite(transfer) && Math.abs(transfer) > .001) {
      this.clearFrames = sameGain ? Math.min(50, this.clearFrames + 1) : 1
      this.calibratedGain = sameGain && this.clearFrames > 1 ? this.calibratedGain * .9 + .1 * transfer : transfer
    }
    if (coherence > .78 && unexplained < .0225 && Math.abs(center + later) <= 2) {
      this.earlier = earlier
      this.direct = center
      this.adjacent = later
    }
    if (this.clearFrames < 12) return
    let rawPower = 0, latestPower = 0, latestDot = 0, predictedPower = 0, predictedDot = 0
    for (let i = 0; i < FRAME; i++) {
      const k = at + WINDOW - FRAME + i, sample = samples[i]! / 32768
      const predicted = this.earlier * output[k-1]! + this.direct * output[k]! + this.adjacent * output[k+1]!
      this.predicted[i] = predicted
      predictedPower += predicted * predicted
      predictedDot += predicted * sample
      const latest = output[output.length - FRAME + i]!
      latestPower += latest * latest
      latestDot += latest * sample
      rawPower += sample * sample
    }
    // A digital loopback already explained down to quantization cannot contain another voice.
    if (latestPower > 1e-9 && rawPower - latestDot * latestDot / latestPower < FRAME * (2 / 32768) ** 2) return
    // The room transfer can change in the middle of the fit window. Subtract only the
    // projection still present in this microphone frame. An old gain must not add speech.
    const scale = predictedPower > 1e-12 ? Math.min(1, Math.max(0, predictedDot / predictedPower)) : 0
    let power = 0, peak = 0
    const residue = new Int16Array(FRAME)
    for (let i = 0; i < FRAME; i++) {
      const value = samples[i]! / 32768 - scale * this.predicted[i]!
      power += value * value
      peak = Math.max(peak, Math.abs(value))
      residue[i] = Math.max(-32768, Math.min(32767, Math.round(value * 32768)))
    }
    const rms = Math.sqrt(power / FRAME)
    // Keep the calibrated transfer for the same 60 ms span used to measure it. A quiet phoneme
    // may briefly mask the far waveform while its neighbouring frames still verify the path.
    if (sameGain && coherence > .32) this.pathAge = 0
    const retainedPath = this.pathAge < 3
    return { samples: residue, rms, peak, retainedPath, audible: rms >= .00030 && power >= .025 * rawPower }
  }
}
