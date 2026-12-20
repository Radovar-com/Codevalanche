/**
 * Voice activity detection: which frames contain a voice, and when a turn ended.
 *
 * THE DEFECT THIS PREVENTS. Whisper does not return "nothing" for silence. Fed
 * a quiet room it returns fluent, confident, entirely invented sentences —
 * subtitle boilerplate it absorbed during training ("Thank you for watching",
 * "Subtitles by the community"). Every whisper.cpp deployment guide says the
 * same thing in the same tone: enable VAD or you will ship hallucinations. A
 * dictation control that sometimes types a sentence the user never spoke is
 * worse than one that does nothing, because the user has to notice it.
 *
 * So silence is removed BEFORE the audio reaches any engine, and a recording
 * that turns out to hold no speech at all is refused here rather than
 * transcribed into fiction.
 *
 * THE SECOND REASON THIS EXISTS. "The user stopped talking" is the same
 * measurement as "this frame is silence, and so were the last N". Dictation
 * needs it to trim; a spoken conversation needs it to know when to answer. One
 * detector, two readers — so a future voice mode inherits a component that has
 * already run against real microphones instead of getting a fresh one written
 * against a demo.
 *
 * RMS against an adaptive noise floor remains the immediate fallback. When a
 * fresh local neural probability is available, it drives the speech decision.
 *
 * Pure: no timers, no DOM, no audio API. Time advances only by frames arriving,
 * which is why a test can play a five-minute conversation in a millisecond.
 */

import {
  CODEVALANCHE_VOICE_FRAME_MS,
  type CodevalancheVoiceFrame,
} from "./codevalancheVoiceAudioFrames.ts"

/**
 * Absolute floor beneath which nothing counts as speech, whatever the adaptive
 * floor says. A muted microphone reports RMS around 1e-7, and a purely relative
 * threshold would happily call the loudest of those "speech" — silence times
 * three is still silence. This is the guard that keeps a muted device from
 * detecting a conversation.
 */
export const CODEVALANCHE_VOICE_ABSOLUTE_SPEECH_FLOOR = 0.005

/** Speech must exceed the noise floor by this factor to open the gate. */
export const CODEVALANCHE_VOICE_SPEECH_ATTACK_RATIO = 3.5

/**
 * A lower ratio closes it. Hysteresis, deliberately: with a single threshold,
 * the natural dip between two syllables crosses it and the gate chatters open
 * and shut several times a word.
 */
export const CODEVALANCHE_VOICE_SPEECH_RELEASE_RATIO = 1.8

/** ~60 ms of sound before the gate opens. Rejects key clicks and desk knocks. */
export const CODEVALANCHE_VOICE_SPEECH_ATTACK_FRAMES = 3

/**
 * ~600 ms of quiet before speech is considered over. Below roughly 400 ms this
 * cuts people off mid-sentence at ordinary pauses; well above it, a dictation
 * feels sluggish and a conversation feels like the machine is not listening.
 */
export const CODEVALANCHE_VOICE_SPEECH_RELEASE_FRAMES = 30

/** Frames used to learn the room before any speech decision is made (~200 ms). */
export const CODEVALANCHE_VOICE_CALIBRATION_FRAMES = 10

export function codevalancheVoiceReleaseThreshold(noiseFloor: number, ratio = CODEVALANCHE_VOICE_SPEECH_RELEASE_RATIO, floor = CODEVALANCHE_VOICE_ABSOLUTE_SPEECH_FLOOR): number {
  return Math.max(noiseFloor * ratio, floor * 0.6)
}

/** The same onset gate for the live estimate and the model's original microphone frames. */
export function hasCodevalancheVoiceNeuralAttack(level: number, probability: number, absoluteFloor = CODEVALANCHE_VOICE_ABSOLUTE_SPEECH_FLOOR): boolean {
  return Number.isFinite(level) && level >= absoluteFloor * 0.2 && probability >= 0.5 && probability <= 1
}

export type CodevalancheVoiceActivityPhase = "calibrating" | "silence" | "speech"

export type CodevalancheVoiceActivityState = {
  readonly phase: CodevalancheVoiceActivityPhase
  /** Learned room level. Adaptive: a loud fan must not read as a held vowel. */
  readonly noiseFloor: number
  /** Frames observed in the current phase. Drives attack and release. */
  readonly phaseFrames: number
  /** Frames seen while calibrating; stops calibration from restarting. */
  readonly calibrationFrames: number
  /** True once any speech has been detected in this session. */
  readonly hasDetectedSpeech: boolean
  /** Consecutive silent frames since the last speech frame. */
  readonly silenceFramesSinceSpeech: number
}

/**
 * What changed. Surfaces read this instead of diffing two states, so "speech
 * started" cannot be inferred twice or missed once.
 */
export type CodevalancheVoiceActivityEvent =
  | { readonly kind: "calibrating" }
  | { readonly kind: "silence" }
  | { readonly kind: "speech-started" }
  | { readonly kind: "speech" }
  | { readonly kind: "speech-ended"; readonly silenceMs: number }

export type CodevalancheVoiceActivityStep = {
  readonly state: CodevalancheVoiceActivityState
  readonly event: CodevalancheVoiceActivityEvent
  /**
   * Whether this frame should be KEPT for transcription.
   *
   * True through the whole speech phase INCLUDING the release window, because
   * the release window is not padding — it holds the tail of the final word.
   * Trimming it produces transcripts that end mid-syllable.
   */
  readonly retain: boolean
}

export const CODEVALANCHE_VOICE_ACTIVITY_INITIAL_STATE: CodevalancheVoiceActivityState = {
  phase: "calibrating",
  noiseFloor: 0,
  phaseFrames: 0,
  calibrationFrames: 0,
  hasDetectedSpeech: false,
  silenceFramesSinceSpeech: 0,
}

export type CodevalancheVoiceActivityOptions = {
  readonly attackRatio?: number
  readonly releaseRatio?: number
  readonly attackFrames?: number
  readonly releaseFrames?: number
  readonly calibrationFrames?: number
  readonly absoluteFloor?: number
}

/**
 * One frame in, one step out. Total over `(state, frame)`.
 *
 * The noise floor only ever adapts DOWNWARD quickly and upward slowly, and
 * never at all while speech is being held. A floor that rose during speech
 * would chase the speaker's own voice and shut the gate on anyone who talks
 * for more than a few seconds — the classic energy-VAD failure, and the reason
 * naive implementations transcribe only the first half of a sentence.
 */
export function reduceCodevalancheVoiceActivity(
  state: CodevalancheVoiceActivityState,
  frame: CodevalancheVoiceFrame,
  options: CodevalancheVoiceActivityOptions = {},
): CodevalancheVoiceActivityStep {
  const attackRatio = options.attackRatio ?? CODEVALANCHE_VOICE_SPEECH_ATTACK_RATIO
  const releaseRatio = options.releaseRatio ?? CODEVALANCHE_VOICE_SPEECH_RELEASE_RATIO
  const attackFrames = options.attackFrames ?? CODEVALANCHE_VOICE_SPEECH_ATTACK_FRAMES
  const releaseFrames = options.releaseFrames ?? CODEVALANCHE_VOICE_SPEECH_RELEASE_FRAMES
  const calibrationFrames = options.calibrationFrames ?? CODEVALANCHE_VOICE_CALIBRATION_FRAMES
  const absoluteFloor = options.absoluteFloor ?? CODEVALANCHE_VOICE_ABSOLUTE_SPEECH_FLOOR

  const level = Number.isFinite(frame.rms) ? Math.max(0, frame.rms) : 0

  if (state.phase === "calibrating") {
    // The streaming detector learns from its opening window. Speech in that
    // window can raise the estimate; the absolute floor is only a lower bound.
    // Offline dictation can instead seed from the finished clip's quiet frames.
    const seen = state.calibrationFrames + 1
    const noiseFloor = state.noiseFloor + (level - state.noiseFloor) / seen
    if (seen < calibrationFrames) {
      return {
        state: { ...state, noiseFloor, calibrationFrames: seen, phaseFrames: seen },
        event: { kind: "calibrating" },
        // Calibration frames are retained: they are real audio, ~200 ms of it,
        // and discarding them clips the first word of anyone who does not wait.
        retain: true,
      }
    }
    return {
      state: {
        ...state,
        phase: "silence",
        noiseFloor,
        calibrationFrames: seen,
        phaseFrames: 0,
        silenceFramesSinceSpeech: 0,
      },
      event: { kind: "silence" },
      retain: true,
    }
  }

  const attackThreshold = Math.max(state.noiseFloor * attackRatio, absoluteFloor)
  const releaseThreshold = codevalancheVoiceReleaseThreshold(state.noiseFloor, releaseRatio, absoluteFloor)
  const neural = typeof frame.speechProbability === "number" && Number.isFinite(frame.speechProbability)
    && frame.speechProbability >= 0 && frame.speechProbability <= 1
    ? frame.speechProbability : null
  // Keep a small acoustic guard even with a confident model result; a muted
  // stream cannot turn into speech solely from stale model state.
  const audible = level >= absoluteFloor * 0.2
  const attack = neural === null ? level > attackThreshold : hasCodevalancheVoiceNeuralAttack(level, neural, absoluteFloor)
  const release = neural === null ? level > releaseThreshold : neural >= 0.35 && audible

  if (state.phase === "silence") {
    if (attack) {
      const phaseFrames = state.phaseFrames + 1
      if (phaseFrames >= attackFrames) {
        return {
          state: {
            ...state,
            phase: "speech",
            phaseFrames: 0,
            hasDetectedSpeech: true,
            silenceFramesSinceSpeech: 0,
          },
          event: { kind: "speech-started" },
          retain: true,
        }
      }
      // THE FLOOR IS NOT UPDATED ON THIS PATH, and that is the whole point.
      // A frame above the attack threshold is candidate SPEECH, not room
      // noise. Folding it into the floor — which an earlier version of this
      // reducer did — lets every utterance raise the bar for the next one, so
      // a long dictation goes progressively deaf and only its opening survives.
      // A unit test pins this: `the noise floor does not chase the speaker's
      // own voice`.
      //
      // Candidate frames are still RETAINED even though the gate has not
      // opened: by the time attack is satisfied these frames are already the
      // beginning of the word, and dropping them is what produces "ood morning".
      return {
        state: { ...state, phaseFrames },
        event: { kind: "silence" },
        retain: true,
      }
    }

    // Adapt only on genuinely quiet frames, and only gently upward. Downward
    // adaptation is fast so that closing a noisy window makes the detector
    // sensitive again within a second rather than a minute.
    const adaptationRate = level < state.noiseFloor ? 0.25 : 0.02
    const noiseFloor = state.noiseFloor + (level - state.noiseFloor) * adaptationRate

    const silenceFramesSinceSpeech = state.hasDetectedSpeech
      ? state.silenceFramesSinceSpeech + 1
      : 0
    return {
      state: { ...state, phaseFrames: 0, noiseFloor, silenceFramesSinceSpeech },
      event: { kind: "silence" },
      // Silence far from any speech is dropped. This is the anti-hallucination
      // cut: what reaches the engine is the spoken part, not the wait before it.
      retain: false,
    }
  }

  // phase === "speech"
  if (release) {
    return {
      state: { ...state, phaseFrames: 0, silenceFramesSinceSpeech: 0 },
      event: { kind: "speech" },
      retain: true,
    }
  }

  const phaseFrames = state.phaseFrames + 1
  if (phaseFrames >= releaseFrames) {
    const silenceMs = Math.round(phaseFrames * CODEVALANCHE_VOICE_FRAME_MS)
    return {
      state: {
        ...state,
        phase: "silence",
        phaseFrames: 0,
        silenceFramesSinceSpeech: phaseFrames,
      },
      event: { kind: "speech-ended", silenceMs },
      retain: true,
    }
  }
  return {
    state: { ...state, phaseFrames, silenceFramesSinceSpeech: phaseFrames },
    event: { kind: "speech" },
    retain: true,
  }
}

/**
 * Convenience over a whole recording: keeps the frames worth transcribing.
 *
 * Returns the retained frames AND whether any speech was found at all. The
 * caller needs the second answer to refuse honestly — "no speech was detected"
 * is a true, actionable message, whereas sending an empty clip to an engine
 * produces either an opaque error or, worse, a hallucinated sentence.
 */
export function selectCodevalancheVoiceSpeechFrames(
  frames: readonly CodevalancheVoiceFrame[],
  options: CodevalancheVoiceActivityOptions = {},
): { readonly frames: CodevalancheVoiceFrame[]; readonly hasSpeech: boolean } {
  let state = seedOfflineCodevalancheVoiceActivity(frames, options)
  const retained: CodevalancheVoiceFrame[] = []
  for (const frame of frames) {
    const step = reduceCodevalancheVoiceActivity(state, frame, options)
    state = step.state
    if (step.retain) retained.push(frame)
  }
  // A recording that never opened the gate is silence no matter how many
  // frames survived calibration, so the frames are dropped with it.
  return state.hasDetectedSpeech
    ? { frames: retained, hasSpeech: true }
    : { frames: [], hasSpeech: false }
}

/** A finished clip can distinguish its quiet stretch from speech at the start. */
function seedOfflineCodevalancheVoiceActivity(
  frames: readonly CodevalancheVoiceFrame[],
  options: CodevalancheVoiceActivityOptions,
): CodevalancheVoiceActivityState {
  const requested = options.calibrationFrames ?? CODEVALANCHE_VOICE_CALIBRATION_FRAMES
  if (!Number.isFinite(requested) || requested <= 0) return CODEVALANCHE_VOICE_ACTIVITY_INITIAL_STATE
  const calibrationFrames = Math.ceil(requested)
  if (frames.length < calibrationFrames) return CODEVALANCHE_VOICE_ACTIVITY_INITIAL_STATE
  const levels = frames.map(frame => Number.isFinite(frame.rms) ? Math.max(0, frame.rms) : 0)
  let leadIn = 0
  for (let index = 0; index < calibrationFrames; index += 1) leadIn += levels[index] ?? 0
  leadIn /= calibrationFrames
  const sorted = [...levels].sort((left, right) => left - right)
  const quietest = sorted[Math.floor(sorted.length * 0.1)] ?? 0
  // A falling noise level alone cannot prove that the opening was speech.
  // Lower a loud opening estimate only when its PCM has voiced periodicity.
  const openingIsLoud = leadIn > Math.max(quietest * CODEVALANCHE_VOICE_SPEECH_ATTACK_RATIO, CODEVALANCHE_VOICE_ABSOLUTE_SPEECH_FLOOR)
  const noiseFloor = openingIsLoud && !hasOfflineOpeningPeriodicity(frames, calibrationFrames)
    ? leadIn : Math.min(leadIn, quietest)
  return { ...CODEVALANCHE_VOICE_ACTIVITY_INITIAL_STATE, phase: "silence", noiseFloor, calibrationFrames }
}

function hasOfflineOpeningPeriodicity(frames: readonly CodevalancheVoiceFrame[], count: number): boolean {
  const samples = frames.slice(0, count).flatMap(frame => Array.from(frame.samples))
  if (samples.length < 400) return false
  const mean = samples.reduce((sum, value) => sum + value, 0) / samples.length
  for (let lag = 32; lag <= 200; lag += 4) {
    let cross = 0, left = 0, right = 0
    for (let index = lag; index < samples.length; index++) {
      const a = samples[index] - mean, b = samples[index - lag] - mean
      cross += a * b; left += a * a; right += b * b
    }
    if (left > 0 && right > 0 && cross / Math.sqrt(left * right) > 0.55) return true
  }
  return false
}

/**
 * Has the speaker finished their turn?
 *
 * Not used by dictation, where the user clicks stop. This is the seam a spoken
 * conversation turns on, declared now and against the same detector dictation
 * exercises daily — so that when voice mode is built, turn-taking is a call
 * into proven code rather than a new detector written against a demo.
 */
export function hasCodevalancheVoiceTurnEnded(
  state: CodevalancheVoiceActivityState,
  turnEndSilenceMs: number,
): boolean {
  if (!state.hasDetectedSpeech) return false
  if (!Number.isFinite(turnEndSilenceMs) || turnEndSilenceMs <= 0) return false
  return state.silenceFramesSinceSpeech * CODEVALANCHE_VOICE_FRAME_MS >= turnEndSilenceMs
}
