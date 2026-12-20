import { CODEVALANCHE_VOICE_FRAME_MS, type CodevalancheVoiceFrame } from "./codevalancheVoiceAudioFrames.ts"
import { CODEVALANCHE_VOICE_SPEECH_ATTACK_FRAMES } from "./codevalancheVoiceActivityDetection.ts"
import { CODEVALANCHE_VOICE_HANDS_FREE_LANGUAGE_MIN_CONFIDENCE, CODEVALANCHE_VOICE_HANDS_FREE_LANGUAGE_TRUST_MS } from "./codevalancheVoiceHandsFreeLanguage.ts"
import type { CodevalancheVoiceTurnSubmission } from "./codevalancheVoiceConversation.ts"
import { endsWithoutCodevalancheVoiceClosingMark } from "./codevalancheVoiceTurnEnd.ts"

// The prepared sentence may be scheduled during the pause, but only becomes
// audible beyond a 600 ms continuation with time for two more microphone frames.
const AUDIBLE_AT_MS = 660
const ARM_AFTER_MS = 520
const MAX_PREVIEW_AGE_MS = 1_550
// A repeated unfinished phrase must stay quiet for the ordinary default pause
// after the first full recording. Custom pause settings select the normal path.
const MATCHING_READING_WAIT_MS = 700

function foreground(frames: readonly CodevalancheVoiceFrame[]): boolean {
  const index = frames.length - 1
  const level = frames[index]!.rms
  if (level < .001) return false
  const room = frames.slice(Math.max(0, index - 12), index).map(each => each.rms).sort((a, b) => a - b)
  const roomGate = Math.max(.001, (room[Math.floor(room.length * .7)] ?? 0) * 2)
  if (level >= roomGate) return true
  const speech = frames.slice(Math.max(0, index - 100), index).map(each => each.rms).sort((a, b) => a - b)
  return level >= Math.max(.001, (speech[Math.floor(speech.length * .8)] ?? 0) * .12)
}

export function roseAboveCodevalancheVoiceRoom(frames: readonly CodevalancheVoiceFrame[], frame: CodevalancheVoiceFrame, through = frames.length): boolean {
  if (frame.rms < .00004) return false
  const room = frames.slice(Math.max(0, through - 12), through).map(each => each.rms).sort((a, b) => a - b)
  return frame.rms >= Math.max(.00004, (room[Math.floor(room.length * .75)] ?? 0) * 2.5)
}

/** Credit a consonant decaying straight after verified speech. Two consecutive
 * frames must clear the later room floor. An isolated click cannot move it. */
function terminalEnergyMs(frames: readonly CodevalancheVoiceFrame[], lastSignal: number): number {
  if (lastSignal < 1) return 0
  const room = frames.slice(-12).map(frame => frame.rms).sort((a, b) => a - b)
  const threshold = Math.max(.001, (room[Math.floor(room.length * .75)] ?? 0) * 2.5)
  const lastVoiced = lastSignal - 1
  let tail = lastVoiced
  for (let i = lastSignal; i < Math.min(frames.length, lastSignal + 9) && i - tail <= 3; i++) {
    if (frames[i - 1]!.rms >= threshold && frames[i]!.rms >= threshold) tail = i
  }
  const count = tail - lastVoiced
  return count >= 3 ? (count - 1) * CODEVALANCHE_VOICE_FRAME_MS : 0
}

/** A receipt for hearing one open utterance. The conversation reducer alone closes and sends it. */
export class CodevalancheVoiceHearingPreview {
  private seq: number | undefined
  private lastSignal = 0
  private lastEnergy = 0
  private closingThrough: number | null = null
  private closingFromEarlyPause = false
  private neuralThrough = 0
  private consecutiveQuiet = 0
  private confirmedForeground = 0
  private foregroundAtLastRead = 0
  private verifiedLanguage: string | null = null
  private languageThrough = 0
  private pendingLanguage: { through: number; language: string } | null = null
  private fullReading: { through: number; words: string; language: string | null } | null = null
  private settledPause: { through: number; repeated: boolean; earliestFrame: number } | null = null
  private attempts = 0
  private lastObserved = 0
  private lastRise = 0
  private cancelledThrough: number | null = null
  private cancelledWords: string | null = null
  private foregroundAtCancellation = 0
  private active = false
  private heard = false
  private submission: CodevalancheVoiceTurnSubmission | undefined
  private reason: "live" | "early-pause" | "pause" | "matching-pause" | "recovered-pause" | null = null

  get armed() { return this.active }
  get handled() { return this.active || this.heard }
  get language() { return this.verifiedLanguage }
  get receipt() { return this.submission }
  get evidence() { return this.reason }

  hasRecentLanguage(seq: number, through: number, language: string | null): boolean {
    return this.seq === seq && language !== null && this.verifiedLanguage === language
      && through >= this.languageThrough && (through - this.languageThrough) * CODEVALANCHE_VOICE_FRAME_MS <= MAX_PREVIEW_AGE_MS
  }

  /** Speech can resume while Whisper is reading a pause. Its words are then
   * obsolete, but two distinct confident readings can still name this utterance. */
  supersededLanguage(seq: number, through: number, currentFrame: number, language: string | null, confidence: number | null): string | null {
    if (seq !== this.seq || this.verifiedLanguage || through > currentFrame
      || through * CODEVALANCHE_VOICE_FRAME_MS < CODEVALANCHE_VOICE_HANDS_FREE_LANGUAGE_TRUST_MS
      || (currentFrame - through) * CODEVALANCHE_VOICE_FRAME_MS > MAX_PREVIEW_AGE_MS) return null
    const prior = this.pendingLanguage
    if (prior && through <= prior.through) return null
    if (!language || (confidence ?? 0) < CODEVALANCHE_VOICE_HANDS_FREE_LANGUAGE_MIN_CONFIDENCE) {
      this.pendingLanguage = null
      return null
    }
    this.pendingLanguage = { through, language }
    if (prior?.language !== language || through - prior.through < 5
      || (through - prior.through) * CODEVALANCHE_VOICE_FRAME_MS > MAX_PREVIEW_AGE_MS) return null
    this.verifiedLanguage = language
    this.languageThrough = through
    return language
  }

  analyzed(seq: number, frames: readonly CodevalancheVoiceFrame[], samples: readonly Int16Array[], probability: number) {
    if (this.seq !== seq || !samples.length) return
    const last = frames.findLastIndex(frame => frame.samples === samples.at(-1))
    const first = last + 1 - samples.length
    if (first < this.neuralThrough || !samples.every((sample, i) => frames[first+i]?.samples === sample)) return
    this.consecutiveQuiet = probability < .35 ? (first === this.neuralThrough ? this.consecutiveQuiet + 1 : 1) : 0
    this.neuralThrough = last + 1
  }

  canReadPause(seq: number, frames: readonly CodevalancheVoiceFrame[], frame: CodevalancheVoiceFrame) {
    return this.seq === seq && this.consecutiveQuiet >= 2 && frames.length - this.neuralThrough <= 4
      && frames.length >= 26 && frames.length - this.lastSignal >= 5 && frames.length - this.lastEnergy >= 3
      && this.confirmedForeground - this.foregroundAtLastRead >= 4 && !this.handled
      && (this.closingThrough === null || (frames.length - this.closingThrough) * CODEVALANCHE_VOICE_FRAME_MS > MAX_PREVIEW_AGE_MS)
      && !roseAboveCodevalancheVoiceRoom(frames, frame)
  }

  requestedEarly() { this.foregroundAtLastRead = this.confirmedForeground }
  invalidateEarly() {
    if (this.closingFromEarlyPause) this.closingThrough = null
    this.closingFromEarlyPause = false
    this.settledPause = null
  }

  /** Before the cue becomes audible the first microphone rise can revoke it
   * directly. The render matcher's history intentionally lags by up to a frame. */
  resumedBeforeSound(frames: readonly CodevalancheVoiceFrame[], frame: CodevalancheVoiceFrame): boolean {
    return this.active && !this.heard && roseAboveCodevalancheVoiceRoom(frames, frame)
  }

  transcript(seq: number, through: number, text: string, language: string | null, pause: boolean, early = false) {
    if (seq !== this.seq) return
    if (language && this.verifiedLanguage && language !== this.verifiedLanguage) {
      this.fullReading = null
      this.settledPause = null
      this.closingThrough = null
      this.cancelledWords = null
    }
    if (language) {
      this.verifiedLanguage = language
      this.languageThrough = through
    }
    const terminal = Boolean(text.trim()) && !endsWithoutCodevalancheVoiceClosingMark(text)
    if (!pause || early) {
      this.closingThrough = terminal ? through : null
      this.closingFromEarlyPause = early
    }
    if (pause) {
      const words = text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim()
      const previous = this.fullReading
      const repeated = Boolean(words && previous && previous.words === words && previous.language === this.verifiedLanguage
        && through - previous.through >= 5 && (through - previous.through) * CODEVALANCHE_VOICE_FRAME_MS <= MAX_PREVIEW_AGE_MS)
      this.settledPause = (terminal || repeated) ? { through, repeated,
        earliestFrame: !terminal && previous ? previous.through + MATCHING_READING_WAIT_MS / CODEVALANCHE_VOICE_FRAME_MS : 0 } : null
      this.fullReading = { through, words, language: this.verifiedLanguage }
    }
  }

  observe(seq: number, frames: readonly CodevalancheVoiceFrame[], eligible: boolean): number | "cancel" | null {
    if (seq !== this.seq) {
      this.finish()
      this.seq = seq
      this.lastSignal = frames.length
      this.lastEnergy = frames.length
    }
    if (!frames.length) return null
    this.lastObserved = frames.length
    const frame = frames[frames.length - 1]!
    if (this.active && frame.outputMatch === "echo") return eligible ? null : this.cancel()
    if (roseAboveCodevalancheVoiceRoom(frames, frame, frames.length - 1)) this.lastRise = frames.length
    if (foreground(frames)) {
      this.lastEnergy = frames.length
      // Room noise can return after the last syllable. Give a new acoustic
      // onset five frames to reach Silero. Only speech moves the longer clock.
      if (frame.speechProbability != null && frame.speechProbability >= .35) {
        this.lastSignal = frames.length
        this.confirmedForeground++
      }
      if (this.active) return this.cancel(true)
      return null
    }
    if (this.active && !eligible) return this.cancel()
    return this.offer(seq, frames, eligible)
  }

  /** A full reading may return between frames, including just before the
   * ordinary endpoint. Check the existing microphone clock without advancing it. */
  offer(seq: number, frames: readonly CodevalancheVoiceFrame[], eligible: boolean): number | null {
    if (seq !== this.seq || !eligible || !frames.length || this.active || this.heard || !this.verifiedLanguage) return null
    const quietMs = (frames.length - this.lastSignal) * CODEVALANCHE_VOICE_FRAME_MS
    const frame = frames[frames.length - 1]!
    if (quietMs < ARM_AFTER_MS || frame.speechProbability == null || frame.speechProbability >= .35
      || (frames.length - this.lastEnergy) * CODEVALANCHE_VOICE_FRAME_MS < 100) return null
    const live = this.attempts === 0 && this.closingThrough !== null && quietMs <= AUDIBLE_AT_MS
      && (frames.length - this.closingThrough) * CODEVALANCHE_VOICE_FRAME_MS <= MAX_PREVIEW_AGE_MS
    const pause = this.settledPause
    const current = pause && this.lastRise <= pause.through && frames.length - this.neuralThrough <= 4
      && this.consecutiveQuiet >= 2 && (frames.length - pause.through) * CODEVALANCHE_VOICE_FRAME_MS <= MAX_PREVIEW_AGE_MS
    const mayRetry = this.attempts === 1 && this.cancelledThrough !== null && pause?.repeated && pause.through > this.cancelledThrough
      && this.confirmedForeground - this.foregroundAtCancellation < CODEVALANCHE_VOICE_SPEECH_ATTACK_FRAMES
      && this.cancelledWords !== null && this.cancelledWords === this.fullReading?.words
    if (!live && !(current && (this.attempts === 0 || mayRetry))) return null
    const wait = Math.max(0, AUDIBLE_AT_MS - quietMs + terminalEnergyMs(frames, this.lastSignal))
    this.reason = mayRetry ? "recovered-pause" : live ? (this.closingFromEarlyPause ? "early-pause" : "live") : pause?.repeated ? "matching-pause" : "pause"
    this.attempts++
    return current && !live ? Math.max(wait, (pause.earliestFrame - frames.length) * CODEVALANCHE_VOICE_FRAME_MS) : wait
  }

  scheduled(submission: CodevalancheVoiceTurnSubmission) { this.submission = submission; this.active = true }
  started() { if (this.active) this.heard = true }
  ended() { this.active = false }
  cancel(transient = false): "cancel" {
    if (this.active && !this.heard) {
      this.cancelledThrough = transient ? this.lastObserved : null
      this.cancelledWords = transient ? this.fullReading?.words ?? null : null
      this.foregroundAtCancellation = this.confirmedForeground
    }
    this.active = false
    return "cancel"
  }
  finish() {
    const submission = this.submission
    this.seq = undefined
    this.closingThrough = null
    this.closingFromEarlyPause = false
    this.neuralThrough = 0
    this.consecutiveQuiet = 0
    this.confirmedForeground = 0
    this.foregroundAtLastRead = 0
    this.verifiedLanguage = null
    this.languageThrough = 0
    this.pendingLanguage = null
    this.active = false
    this.attempts = 0
    this.lastObserved = 0
    this.lastRise = 0
    this.cancelledThrough = null
    this.cancelledWords = null
    this.reason = null
    this.foregroundAtCancellation = 0
    this.fullReading = null
    this.settledPause = null
    this.heard = false
    this.submission = undefined
    return submission
  }
}
