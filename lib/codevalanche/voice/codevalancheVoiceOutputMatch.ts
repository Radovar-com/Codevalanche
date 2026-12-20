import { CodevalancheVoiceEchoResidual } from "./codevalancheVoiceEchoResidual.ts"
import type { CodevalancheVoiceFrame } from "./codevalancheVoiceAudioFrames.ts"

export function silenceCodevalancheVoiceEcho(frame: CodevalancheVoiceFrame): CodevalancheVoiceFrame {
  return { ...frame, rms: 0, peak: 0, samples: new Int16Array(frame.samples.length) }
}

type Match = CodevalancheVoiceFrame["outputMatch"]

// 2 kHz is enough to align voiced speech. Four mic frames leave one frame of timing slack between audio clocks.
const STRIDE = 8
const BLOCK = 40
const WINDOW = 3 * BLOCK
const MAX_REFERENCE = 1_120

/** Best normalized waveform correlation over the output history, including inverted acoustic paths. */
function findDelay(input: Float64Array, render: Float64Array, powers: Float64Array, count: number, size: number, energy: number) {
  let offset = 0, gain = 0, explained = 0
  for (let start = 0; start <= count - size; start++) {
    const power = powers[start + size]! - powers[start]!
    if (power < 1e-10) continue
    let dot = 0
    for (let j = 0; j < size; j++) dot += input[j]! * render[start + j]!
    const projection = dot * dot / power
    if (projection > explained) {
      offset = start
      gain = dot / power
      explained = projection
    }
  }
  return { offset, gain, correlation: Math.sqrt(explained / energy) }
}

// Refine a candidate at the original 16 kHz clock. A reflection arriving between two 2 kHz
// samples otherwise leaves a surprisingly large residue that sounds exactly like speech.
function refineDelay(input: Float64Array, render: Float64Array, coarse: number, length: number, size: number) {
  let offset = coarse * STRIDE, gain = 0, explained = 0
  const end = Math.min(length - size * STRIDE, offset + STRIDE - 1)
  for (let start = Math.max(0, offset - STRIDE + 1); start <= end; start++) {
    let dot = 0, power = 0
    for (let j = 0; j < size; j++) {
      const value = render[start + j * STRIDE]!
      dot += input[j]! * value
      power += value * value
    }
    if (power > 1e-10 && dot * dot > explained * power) {
      explained = dot * dot / power
      offset = start
      gain = dot / power
    }
  }
  return { offset, gain, explained }
}

/** Measure how far the output actually advanced since the previous capture callback. Windows
 * can deliver two 20 ms microphone frames while the Web Audio analyser still exposes the same window. */
class OutputClock {
  private readonly anchor = new Float32Array(64)
  private distance = 0
  private energy = 0

  reset() { this.energy = 0 }

  advance(output: Float32Array): number {
    let advance = BLOCK * STRIDE, best = 0
    const previous = output.length - this.distance
    if (this.energy > 1e-8 && previous >= 0) {
      const match = (shift: number) => {
        const start = previous - shift
        if (start < 0 || start + 256 > output.length) return
        let dot = 0, power = 0
        for (let i = 0; i < this.anchor.length; i++) {
          const value = output[start + 4*i]!
          dot += value * this.anchor[i]!
          power += value * value
        }
        if (dot > 0 && power > 1e-8 && dot*dot > best*power*this.energy) {
          best = dot*dot/(power*this.energy)
          advance = shift
        }
      }
      // Repeated and normally advanced snapshots usually match exactly on the first three checks.
      for (const shift of [0,320,640,960]) {
        match(shift)
        if (best > 0.99999) break
      }
      if (best <= 0.99999) {
        for (let shift = -16; shift <= Math.min(previous,2400); shift += 4) match(shift)
        const coarse = advance
        for (let shift = coarse-3; shift <= coarse+3; shift++) match(shift)
      }
    }
    this.energy = 0
    for (let distance = 1024; distance <= Math.min(6400,output.length); distance += 1024) {
      const start = output.length-distance
      let power = 0
      for(let i=0;i<this.anchor.length;i++) power += output[start+4*i]!**2
      if(power <= this.energy) continue
      this.energy=power
      this.distance=distance
    }
    if (this.energy) {
      const start = output.length-this.distance
      for(let i=0;i<this.anchor.length;i++) this.anchor[i]=output[start+4*i]!
    }
    return best > 0.9 ? advance : BLOCK * STRIDE
  }
}

/**
 * Compare incoming microphone PCM with the actual post-gain output. Both an ordinary syllable
 * and a loudspeaker echo score as speech in Silero. Only the echo follows this waveform.
 * Scratch space and acoustic estimates belong to one capture session.
 */
class RenderedSpeechClassifier {
  clockAdjustment = 0
  coarseDelay: number | null = null
  private readonly clock = new OutputClock()
  private readonly history = new Float64Array(WINDOW + BLOCK)
  private readonly detail = new Float64Array(WINDOW + BLOCK)
  private readonly render = new Float64Array(MAX_REFERENCE)
  private readonly denseRender = new Float64Array(MAX_REFERENCE * STRIDE)
  private readonly sums = new Float64Array(MAX_REFERENCE * STRIDE + 1)
  private readonly powers = new Float64Array(MAX_REFERENCE + 1)
  private readonly residual = new Float64Array(WINDOW)
  frames = 0
  private previousMic = 0
  private quietOutputFrames = 0
  private isolatedOutput = false
  private delay = -1
  private gain = 0
  private error = 1
  private matches = 0

  reset() {
    this.frames = 0
    this.clock.reset()
    this.previousMic = 0
    this.delay = -1
    this.quietOutputFrames = 0
    this.fineDelay = -1
    this.isolatedOutput = false
    this.matches = 0
  }

  private fineDelay = -1

  private matchesFineStructure(start: number, count: number): boolean {
    const mic = this.detail.subarray(start, start + WINDOW)
    let energy = 0
    for (const x of mic) energy += x * x
    if (energy < 1e-10) return false
    // Speech in headphones can have the same pitch as a person nearby. Check higher-frequency structure
    // at every sample phase before relearning a newly audible loudspeaker.
    let best = 0, delay = -1
    for (let phase = 0; phase < STRIDE; phase++) {
      let power = 0
      const blocks = phase === 0 ? count : count - 1
      for (let i = 0; i < blocks; i++) {
        const t = phase + STRIDE * i
        const value = ((this.sums[t+2]! - this.sums[t]!) - (this.sums[t+6]! - this.sums[t+2]!)
          + (this.sums[t+8]! - this.sums[t+6]!)) / STRIDE
        this.render[i] = value
        power += value * value
        this.powers[i+1] = power
      }
      const match = findDelay(mic, this.render, this.powers, blocks, WINDOW, energy)
      if (match.correlation > best) {
        const offset = match.offset * STRIDE + phase
        let dot = 0, lowPower = 0, micPower = 0
        for (let j = 0; j < WINDOW; j++) {
          const v = this.denseRender[offset + STRIDE*j]!, m = this.history[start+j]!
          dot += v * m
          lowPower += v * v
          micPower += m * m
        }
        // Harmonics can coincide at unrelated lags. The low and high bands must share the path and polarity.
        if (dot * match.gain > 0 && dot * dot > 0.36 * lowPower * micPower) {
          best = match.correlation
          delay = count*STRIDE - offset - WINDOW*STRIDE
        }
      }
    }
    const stable = this.fineDelay >= 0 && Math.abs(delay - this.fineDelay) <= 24
    this.fineDelay = delay
    return best >= 0.85 || (stable && best >= 0.65)
  }

  classify(samples: Int16Array, output: Float32Array | null): Match {
    if (!output || samples.length !== BLOCK * STRIDE || output.length < BLOCK * STRIDE) {
      this.reset()
      return undefined
    }
    const adjustment = this.clock.advance(output) - samples.length
    this.clockAdjustment = adjustment
    this.coarseDelay = null
    if (this.matches) this.delay += adjustment / STRIDE
    if (this.fineDelay >= 0) this.fineDelay += adjustment
    this.history.copyWithin(0, BLOCK)
    this.detail.copyWithin(0, BLOCK)
    for (let i = 0; i < BLOCK; i++) {
      let average = 0
      for (let k = 0; k < STRIDE; k++) average += samples[i * STRIDE + k]!
      const j = i * STRIDE
      this.detail[WINDOW + i] = (samples[j]! + samples[j+1]! - samples[j+2]! - samples[j+3]!
        - samples[j+4]! - samples[j+5]! + samples[j+6]! + samples[j+7]!) / (STRIDE * 32768)
      average /= STRIDE * 32768
      this.history[WINDOW + i] = average - 0.72 * this.previousMic
      this.previousMic = average
    }
    this.frames = Math.min(this.frames + 1, 4)
    const count = Math.min(MAX_REFERENCE, Math.floor(output.length / STRIDE))
    const head = output.length - count * STRIDE
    const length = count * STRIDE
    let rawPeak = 0, power = 0
    for (let i = 0; i < length; i++) {
      const value = output[head + i]!
      this.sums[i + 1] = this.sums[i]! + value
      rawPeak = Math.max(rawPeak, Math.abs(value))
    }
    if (rawPeak < 0.00001) return "independent"
    for (let i = 0; i <= length - STRIDE; i++) {
      const average = (this.sums[i + STRIDE]! - this.sums[i]!) / STRIDE
      const previous = i >= STRIDE ? (this.sums[i]! - this.sums[i - STRIDE]!) / STRIDE : 0
      this.denseRender[i] = average - 0.72 * previous
    }
    for (let i = 0; i < count; i++) {
      const value = this.denseRender[i * STRIDE]!
      this.render[i] = value
      power += value * value
      this.powers[i + 1] = power
    }
    if (power < 1e-10) return undefined
    if (this.frames < 3) return undefined

    const size = WINDOW
    // Exclude the newest 20 ms once enough history is available. Even an output clock one frame behind capture can align.
    const historyStart = this.frames === 3 ? BLOCK : 0
    const input = this.history.subarray(historyStart, historyStart + size)
    let micPower = 0
    for (let i = 0; i < size; i++) micPower += input[i]! * input[i]!
    // A headphone or well-cancelled output leaves the mic quiet even as the actual rendered signal
    // stays active. A coincidental harmonic match with the next speaker cannot establish a new acoustic path.
    const recent = Math.min(400, count)
    const outputPower = (this.powers[count]! - this.powers[count - recent]!) / recent
    if (outputPower > 0.00001 && micPower / size < Math.max(4e-9, outputPower * 1e-5)) {
      if (++this.quietOutputFrames >= 10) this.isolatedOutput = true
    } else this.quietOutputFrames = 0
    if (micPower < 1e-10 || count < size) return undefined
    const coarse = findDelay(input, this.render, this.powers, count, size, micPower)
    if (coarse.correlation < 0.35) return "independent"
    const direct = refineDelay(input, this.denseRender, coarse.offset, length, size)
    this.coarseDelay = length - size * STRIDE - direct.offset - (this.frames === 4 ? BLOCK * STRIDE : 0)
    if (direct.explained < micPower * 0.4 ** 2) return "independent"

    let residualPower = 0
    for (let j = 0; j < size; j++) {
      const value = input[j]! - direct.gain * this.denseRender[direct.offset + j * STRIDE]!
      this.residual[j] = value
      residualPower += value * value
    }
    // Fit delayed reflections to the actual residual. A room can introduce a second or third voiced copy
    // tens of milliseconds after the direct path. That growing residual still belongs to the speaker.
    for (let tap = 0; tap < 4 && residualPower > micPower * 0.0025; tap++) {
      const coarseReflection = findDelay(this.residual, this.render, this.powers, count, size, residualPower)
      if (coarseReflection.correlation < 0.35) break
      const reflection = refineDelay(this.residual, this.denseRender, coarseReflection.offset, length, size)
      if (reflection.explained < residualPower * 0.42 ** 2) break
      let remaining = 0
      for (let j = 0; j < size; j++) {
        const value = this.residual[j]! - reflection.gain * this.denseRender[reflection.offset + j * STRIDE]!
        this.residual[j] = value
        remaining += value * value
      }
      residualPower = remaining
    }
    const error = Math.sqrt(Math.max(0, residualPower / micPower))
    if (1 - error * error < 0.54 * 0.54) return this.isolatedOutput ? "independent" : undefined
    const delay = count - size - direct.offset / STRIDE - (this.frames === 4 ? BLOCK : 0)
    const samePath = Math.abs(delay - this.delay) <= 3 && Math.abs(direct.gain - this.gain) <= Math.abs(this.gain) * 0.35
    if (this.matches >= 5 && error > Math.max(0.13, 2 * this.error + 0.04)) return "independent"
    this.error = samePath ? this.error + (error - this.error) * (error > this.error ? 0.025 : 0.12) : error
    this.gain = direct.gain
    this.delay = delay
    this.matches = samePath ? this.matches + 1 : 1
    if (this.isolatedOutput) {
      if (!this.matchesFineStructure(historyStart, count)) return "independent"
      if (this.matches >= 3) this.isolatedOutput = false
    }
    return "echo"
  }
}

function withRecognitionGain(frame: CodevalancheVoiceFrame, requested: number): CodevalancheVoiceFrame {
  if (requested <= 1 || frame.peak === 0) return frame
  const gain = Math.min(requested, 0.85 / Math.max(frame.peak, 0.0001))
  if (gain <= 1) return frame
  const samples = Int16Array.from(frame.samples, value => Math.max(-32768, Math.min(32767, Math.round(value * gain))))
  return { ...frame, samples, rms: frame.rms * gain, peak: frame.peak * gain }
}

/** Local speech detection is amplitude-sensitive. Measure the lower part of the room's
 * recent energy distribution and give only clearly emerging, quiet audio a bounded gain. */
class BargeRecognitionLevel {
  private readonly levels = new Float32Array(32)
  private readonly ordered = new Float32Array(32)
  private count = 0
  private position = 0
  private floor = Infinity
  private gain = 1
  private remaining = 0

  reset() {
    this.count = 0
    this.position = 0
    this.floor = Infinity
    this.gain = 1
    this.remaining = 0
  }

  observe(level: number) {
    // A vowel belongs to the current speaker. Learning its level as room noise would
    // hide the following consonant, even when the loudspeaker has already been removed.
    if (this.remaining > 0 && --this.remaining > 0) return
    this.levels[this.position] = level
    this.position = (this.position + 1) % this.levels.length
    this.count = Math.min(this.levels.length, this.count + 1)
    if (this.count < 8 || this.position % 4) return
    this.ordered.set(this.levels.subarray(0, this.count))
    const values = this.ordered.subarray(0, this.count).sort()
    this.floor = values[Math.floor(values.length / 5)]!
  }

  forRecognition(frame: CodevalancheVoiceFrame, microphone: CodevalancheVoiceFrame) {
    const aboveRoom = frame.rms >= Math.max(0.00025, this.floor * 2.5)
    if (!this.remaining) {
      if (!aboveRoom || frame.rms >= 0.02 || microphone.rms >= 0.025 || microphone.peak >= 0.12) return frame
      // One gain for the utterance keeps the relative energies of vowels and consonants.
      this.gain = Math.min(16, 0.025 / frame.rms)
    }
    if (aboveRoom) this.remaining = 12 // 240 ms covers a short inter-syllable pause.
    return withRecognitionGain(frame, this.gain)
  }
}

export class CodevalancheVoiceOutputMatcher {
  private readonly microphone = new RenderedSpeechClassifier()
  private readonly recognitionLevel = new BargeRecognitionLevel()
  private readonly echoResidual = new CodevalancheVoiceEchoResidual()
  private residualMatcher?: RenderedSpeechClassifier
  private tailFrames = 0
  private interruptedGain = 1

  reset() {
    this.interruptedGain = 1
    this.resetOutput()
  }

  private resetOutput() {
    this.microphone.reset()
    this.recognitionLevel.reset()
    this.echoResidual.reset()
    this.residualMatcher?.reset()
  }

  classify(samples: Int16Array, output: Float32Array | null): Match {
    return this.microphone.classify(samples, output)
  }

  prepare(frame: CodevalancheVoiceFrame, playing: boolean, readOutput: () => Float32Array | null, continueVerifiedSpeech = false) {
    // After a verified interruption the same person is still speaking. Dropping 24 dB
    // at this boundary makes the recurrent detector declare an endpoint inside a word.
    if (playing || !continueVerifiedSpeech) this.interruptedGain = 1
    if (playing) this.tailFrames = 28
    else if (this.tailFrames > 0) this.tailFrames--
    else {
      if (this.microphone.frames) this.resetOutput()
      this.recognitionLevel.observe(frame.rms)
      return { capture: frame, neural: withRecognitionGain(frame, this.interruptedGain) }
    }
    const output = readOutput()
    let match = this.classify(frame.samples, output)
    if (!this.microphone.frames || !output) {
      this.echoResidual.reset()
      this.residualMatcher?.reset()
      return { capture: frame, neural: withRecognitionGain(frame, this.interruptedGain) }
    }
    const residue = this.echoResidual.observe(frame, output, this.microphone.clockAdjustment, this.microphone.coarseDelay)
    this.recognitionLevel.observe(residue?.rms ?? frame.rms)
    let neural = frame
    if (residue) {
      this.residualMatcher ??= new RenderedSpeechClassifier()
      const residualMatch = this.residualMatcher.classify(residue.samples, output)
      neural = residue.audible
        ? { ...frame, samples: residue.samples, rms: residue.rms, peak: residue.peak }
        : silenceCodevalancheVoiceEcho(frame)
      if (residue.audible && (residualMatch === "independent" || residue.retainedPath)) match = "independent"
    } else if (match === "echo") {
      neural = silenceCodevalancheVoiceEcho(frame)
    }
    if (playing && match) {
      const capture: CodevalancheVoiceFrame = { ...(match === "echo" ? frame : neural), outputMatch: match }
      const recognition = match === "independent" || residue?.audible ? this.recognitionLevel.forRecognition(neural, frame) : neural
      if (match === "independent" && recognition.rms > neural.rms) this.interruptedGain = recognition.rms / neural.rms
      return { capture, neural: recognition }
    }
    const capture = residue && match === "echo" ? silenceCodevalancheVoiceEcho(frame) : neural
    return { capture, neural: match === "echo" ? neural : withRecognitionGain(neural, this.interruptedGain) }
  }
}
