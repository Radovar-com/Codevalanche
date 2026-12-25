/**
 * Voice mode: the frames heard while the assistant itself is making a sound —
 * a reply (`reduceCodevalancheVoiceSpeakingFrame`) or the loop's own short cue
 * (`reduceCodevalancheVoiceCueFrame`). Both judge the person against the
 * assistant's measured echo, never against the quiet room. Split out of
 * `codevalancheVoiceConversation.ts`, which calls these from its frame reducer.
 */

import { CODEVALANCHE_VOICE_FRAME_MS, type CodevalancheVoiceFrame } from "./codevalancheVoiceAudioFrames.ts"
import { silenceCodevalancheVoiceEcho } from "./codevalancheVoiceOutputMatch.ts"
import { CODEVALANCHE_VOICE_ABSOLUTE_SPEECH_FLOOR, type CodevalancheVoiceActivityState } from "./codevalancheVoiceActivityDetection.ts"
import type {
  CodevalancheVoiceConversationEffect,
  CodevalancheVoiceConversationOptions,
  CodevalancheVoiceConversationState,
  CodevalancheVoiceConversationStep,
} from "./codevalancheVoiceConversation.ts"

const NO_EFFECTS: readonly CodevalancheVoiceConversationEffect[] = []

/**
 * The guard window runs once per reply (stage 5, 23 Oct 2026). The natural
 * voice plays a reply sentence by sentence, and every sentence used to zero the
 * echo estimate and open a fresh 700 ms guard; a person who started talking as
 * a sentence began was learned as the speaker's echo, the bar rose above their
 * voice, and they could not interrupt for the rest of the reply. Once a reply's
 * echo is measured, a later sentence keeps it: speakingFrames starts here.
 */
export const CODEVALANCHE_VOICE_ECHO_GUARD_PASSED = 1_000_000

/**
 * Whether playback starting again keeps the reply's measured echo: only after
 * a gap between sentences. After a longer silence (a delayed real playback) it
 * may be louder than what was measured, and gets a fresh guard as before.
 */
export function keepsCodevalancheVoiceEchoGuard(state: CodevalancheVoiceConversationState): boolean {
  return Boolean(state.echoGuardDone) && state.speakingFrames < framesForMs(SENTENCE_GAP_MS)
}
const SENTENCE_GAP_MS = 1_000

/**
 * After the guard, the estimate may follow the speaker up to this many times
 * what the guard measured, never further (stage 5). The microphone hears the
 * person as well as the speaker: a person's quieter syllables, under the bar,
 * used to lift the estimate step by step until the bar sat above their voice.
 */
const ECHO_CEILING_RATIO = 2
const BARGE_IN_DIP_MS = 200
const VERIFIED_DUCK_MS = 80
const VERIFIED_STOP_MS = 200
const VERIFIED_MIN_RMS = 0.00035
// The ordinary neural gate uses one fifth of the configured absolute energy floor.
export const CODEVALANCHE_VOICE_VERIFIED_ACTIVITY = { absoluteFloor: 5 * VERIFIED_MIN_RMS }
const MAX_MATCHED_HISTORY_MS = 5_000

export function isCodevalancheVoiceIndependentSignal(frame: CodevalancheVoiceFrame): boolean {
  return frame.outputMatch === "independent" && frame.rms >= VERIFIED_MIN_RMS
}

function verifiedIndependentSpeech(frame: CodevalancheVoiceFrame): boolean {
  return isCodevalancheVoiceIndependentSignal(frame) && typeof frame.speechProbability === "number" && frame.speechProbability >= 0.65
}

// Brief losses of speaker matching can leave a low-confidence residual.
// After a match, require the normal number of verified speech frames.
function recentEchoFrames(history: readonly CodevalancheVoiceFrame[]) {
  const start = Math.max(0, history.length - framesForMs(400))
  let matches = 0
  for (let i = history.length - 1; i >= start; i--) {
    if (history[i]!.outputMatch === "echo" && ++matches >= 3) break
  }
  return matches
}

// Fast path only for continuous foreground audio. The detector describes a
// window, so the first frames can predate its confidence rise. Never bridge
// a missing reference or count the speaker's own signal toward this path.
function clearForeground(history: readonly CodevalancheVoiceFrame[]) {
  const count = framesForMs(140)
  if (history.length < count) return false
  for (let i = 1; i <= count; i++) {
    const frame = history[history.length - i]!
    if (frame.outputMatch !== "independent" || frame.rms < 0.005
      || (i <= 3 && (frame.speechProbability ?? 0) < 0.9)) return false
  }
  return true
}

/** The new neural result describes audio that was already in its analysis window. Recover
 * at most 60 ms of immediately preceding, independent sound which rose above the recent room. */
function confirmedOnsetFrames(history: readonly CodevalancheVoiceFrame[], current: CodevalancheVoiceFrame): number {
  const maxOnset = 3, floorFrames = 12
  if ((current.speechProbability ?? 0) < 0.8 || history.length < maxOnset + floorFrames) return 0
  const room = history.slice(-maxOnset - floorFrames, -maxOnset).map(frame => frame.rms).sort((a, b) => a - b)
  const minimum = Math.max(VERIFIED_MIN_RMS, 2 * room[Math.floor(floorFrames / 2)]!, current.rms / 4)
  let preceding = 0
  for (let i = history.length - 1; i >= history.length - maxOnset; i--) {
    const frame = history[i]!
    if (frame.outputMatch !== "independent" || frame.rms < minimum) break
    preceding++
  }
  return preceding
}

/** Once independently heard speech has ducked the speaker, a vowel can be briefly masked by
 * its echo. Only independently verified frames count, with at most two masked 20 ms frames
 * and at least two verified frames after the last gap. The clock alone cannot finish a stop. */
function sustainsDuckedSpeech(history: readonly CodevalancheVoiceFrame[], requiredFrames: number): boolean {
  const maxMaskedFrames = 2
  const start = Math.max(0, history.length - requiredFrames - maxMaskedFrames)
  let verified = 0, masked = 0
  for (let i = history.length - 1; i >= start; i--) {
    const frame = history[i]!
    if (verifiedIndependentSpeech(frame)) {
      if (++verified >= requiredFrames) return true
    } else {
      const probableSpeech = typeof frame.speechProbability === "number" && frame.speechProbability >= 0.8
      if (verified < 2 || frame.outputMatch !== "echo" || !probableSpeech) return false
      if (++masked > maxMaskedFrames) return false
    }
  }
  return false
}

export function framesForMs(ms: number): number {
  return Math.max(1, Math.round(ms / CODEVALANCHE_VOICE_FRAME_MS))
}

function pushPreRoll(
  preRoll: readonly CodevalancheVoiceFrame[],
  frame: CodevalancheVoiceFrame,
  capacity: number,
): readonly CodevalancheVoiceFrame[] {
  const next = [...preRoll, frame]
  return next.length > capacity ? next.slice(next.length - capacity) : next
}

/** Retain the onset of a quiet interruption while the local speech score and output match settle. */
function pushPlaybackFrame(state: CodevalancheVoiceConversationState, frame: CodevalancheVoiceFrame, fallbackCapacity: number) {
  const bounded = frame.outputMatch || state.preRoll.length > fallbackCapacity
    ? Math.max(fallbackCapacity, framesForMs(MAX_MATCHED_HISTORY_MS)) : fallbackCapacity
  const clean = frame.outputMatch === "echo" ? silenceCodevalancheVoiceEcho(frame) : frame
  return pushPreRoll(state.preRoll, clean, bounded)
}

function interruptionFrames(history: readonly CodevalancheVoiceFrame[], verified: boolean, fallbackCapacity: number, preRollMs: number) {
  if (!verified) return history.slice(-fallbackCapacity)
  let onset = history.length, firstScore = history.length, silence = 0
  for (let i = history.length - 1; i >= 0; i--) {
    const frame = history[i]!
    if (frame.rms >= VERIFIED_MIN_RMS / 2 && frame.outputMatch !== "echo") {
      silence = 0
      onset = i
      if ((frame.speechProbability ?? 0) >= 0.25) firstScore = i
    } else if (++silence >= framesForMs(500)) break
  }
  // In a noisy room, bound the unscored lead-in without clipping an initial weak consonant.
  const first = Math.max(onset, firstScore - framesForMs(600))
  return history.slice(Math.max(0, first - framesForMs(preRollMs)))
}

type OpenUtterance = (
  state: CodevalancheVoiceConversationState,
  frames: readonly CodevalancheVoiceFrame[],
  speechFrames: number,
  echoSource: CodevalancheVoiceConversationState["interrupted"],
  verifiedOutput?: boolean,
) => CodevalancheVoiceConversationStep

/** Echo estimate attack: a loud passage raises the bar within a few frames. */
const ECHO_RISE_RATE = 0.5
/**
 * Echo estimate release, deliberately slow. Between two sentences the engine
 * goes quiet for 200-300 ms; letting the estimate fall to the room floor in
 * that gap would make the next sentence's first syllable read as the user.
 */
const ECHO_FALL_RATE = 0.05

/**
 * One frame while a cue sounds. The same rule as `reduceCodevalancheVoiceSpeakingFrame` — a
 * short guard, an echo estimate that rises fast and falls slow, a margin
 * above it — so the acknowledgement leaking into the microphone is never a
 * turn, and a person who keeps talking over it is heard within
 * `bargeInDuckMs`: the cue stops and their words join the turn.
 */
export function reduceCodevalancheVoiceCueFrame(
  state: CodevalancheVoiceConversationState,
  frame: CodevalancheVoiceFrame,
  activity: CodevalancheVoiceActivityState,
  options: CodevalancheVoiceConversationOptions,
  openUtterance: OpenUtterance,
  preRollCapacity: number,
): CodevalancheVoiceConversationStep {
  const preRoll = pushPlaybackFrame(state, frame, preRollCapacity)
  const level = Number.isFinite(frame.rms) ? Math.max(0, frame.rms) : 0
  const withinGuard = (state.cueFrames ?? 0) <= framesForMs(options.cueGuardMs)
  const threshold = Math.max(state.echoLevel * options.bargeInMarginRatio, CODEVALANCHE_VOICE_ABSOLUTE_SPEECH_FLOOR)
  const independentSpeech = verifiedIndependentSpeech(frame)
  const over = frame.outputMatch !== "echo" && (independentSpeech || (!withinGuard && level > threshold && isNeuralSpeech(frame)))
  const echoLevel = over
    ? state.echoLevel
    : state.echoLevel + (level - state.echoLevel) * (level > state.echoLevel ? ECHO_RISE_RATE : ECHO_FALL_RATE)
  const loudFrames = over ? state.loudFrames + 1 : 0
  const duckMs = independentSpeech ? Math.min(options.bargeInDuckMs, VERIFIED_DUCK_MS) : options.bargeInDuckMs
  if (loudFrames < framesForMs(duckMs)) {
    return { state: { ...state, preRoll, echoLevel, loudFrames }, effects: NO_EFFECTS }
  }
  // The detector did not hear these frames as speech (they were measured
  // against the cue instead), so it is told the person is talking now.
  const speaking: CodevalancheVoiceActivityState = {
    ...activity,
    phase: "speech",
    phaseFrames: 0,
    hasDetectedSpeech: true,
    silenceFramesSinceSpeech: 0,
  }
  const frames = interruptionFrames(preRoll, independentSpeech, preRollCapacity, options.preRollMs)
  return openUtterance({ ...state, activity: speaking, loudFrames: 0, echoLevel: 0 }, frames, loudFrames, null, independentSpeech)
}

/** Without a neural reading the level alone decides, as before stage 2. */
function isNeuralSpeech(frame: CodevalancheVoiceFrame): boolean {
  const probability = frame.speechProbability
  if (typeof probability !== "number" || !Number.isFinite(probability)) return true
  return probability >= 0.5
}

/**
 * One frame while the assistant is speaking: is this the user talking over it?
 *
 * THE DEFECT THIS REPLACES (owner report, 2026-09-06: "the reply is converted
 * to speech but interrupted immediately"). The previous rule asked the ordinary
 * voice detector whether the frame was loud, and the detector answers relative
 * to the ROOM. But the room now contains the assistant. The sequence was:
 *
 *   t+0 ms    `speak` starts; the detector is reset to `calibrating`.
 *   t+200 ms  calibration ends. The speech engine has not made a sound yet, so
 *             the floor it learned is the quiet room (~0.001).
 *   t+250 ms  the assistant's voice reaches the microphone.
 *   t+310 ms  three frames over `max(floor*3.5, 0.005)` -> "speech-started".
 *   t+540 ms  240 ms of them -> barge-in. The reply is cancelled after roughly
 *             290 ms of audible speech, every single time.
 *
 * A test pins the numbers (`the assistant's own voice never interrupts the
 * reply`), and the probe that found it showed the cancel firing at 540 ms for
 * EVERY leak level from 0.006 to 0.3 — that is, for any echo at all, because
 * the only threshold that mattered was the absolute floor.
 *
 * THE RULE NOW.
 *
 *  1. GUARD WINDOW. For `echoGuardMs` after `speak` starts, barge-in cannot
 *     fire; frames only feed the estimate. This covers the engine's start
 *     latency, during which there is nothing to measure.
 *  2. ECHO LEVEL. A running estimate of the assistant's own level at the
 *     microphone. Rises fast, falls slow: a loud clause must raise the bar
 *     immediately, and the 200-300 ms gap between two sentences must not drop
 *     it back to the room floor.
 *  3. THRESHOLD. A frame counts toward barge-in only when it exceeds
 *     `max(echoLevel * bargeInMarginRatio, absoluteFloor)`.
 *  4. SUSTAIN. `bargeInSpeechMs` of continuous speech: frames over the bar
 *     count; a dip under it of at most `BARGE_IN_DIP_MS` that the speech model
 *     still calls speech holds the count (stage 5: measured in the app, a
 *     person's gaps between words sit under the bar for 100-140 ms while the
 *     speech model stays near 1.0, and a real Romanian sentence took 3.3-3.6 s
 *     to stop the reply; with 200 ms it stops ~0.7 s after they start).
 *     Anything else resets it. Frames below the
 *     threshold are attributed to the assistant and feed the estimate.
 *
 * WHY NOT JUST TRUST ECHO CANCELLATION. The capture asks for it
 * (`echoCancellation: true`), but the reply is rendered by the OS speech stack,
 * not by the page's audio graph, so Chromium's canceller has no reference
 * signal for it. On the installed shell the leak is real and measurable — which
 * is exactly what the trace records, so the ratio can be tuned against numbers
 * from the binary instead of guessed at again.
 */
export function reduceCodevalancheVoiceSpeakingFrame(
  state: CodevalancheVoiceConversationState,
  frame: CodevalancheVoiceFrame,
  activity: CodevalancheVoiceActivityState,
  options: CodevalancheVoiceConversationOptions,
  preRollCapacity: number,
): CodevalancheVoiceConversationStep {
  const preRoll = pushPlaybackFrame(state, frame, preRollCapacity)
  const level = Number.isFinite(frame.rms) ? Math.max(0, frame.rms) : 0
  const hasPlaybackEvidence = state.playbackActive || state.echoLevel > 0
  const speakingFrames = hasPlaybackEvidence ? state.speakingFrames + 1 : 0
  const withinGuard = hasPlaybackEvidence && speakingFrames <= framesForMs(options.echoGuardMs)

  const threshold = Math.max(
    hasPlaybackEvidence ? state.echoLevel * options.bargeInMarginRatio : activity.noiseFloor * 3.5,
    CODEVALANCHE_VOICE_ABSOLUTE_SPEECH_FLOOR,
  )
  const matchedEcho = frame.outputMatch === "echo"
  // A quiet voice independent of the actual output need not exceed the loudspeaker or wait for its guard.
  // Require the neural model for this path. Hosts without an output reference retain their existing rule.
  const independentSpeech = verifiedIndependentSpeech(frame)
  const aboveBar = !matchedEcho && ((!withinGuard && activity.phase !== "calibrating" && level > threshold) || independentSpeech)
  const over = aboveBar && isNeuralSpeech(frame)
  const inDip = !matchedEcho && !over && (!withinGuard || frame.outputMatch === "independent") && state.loudFrames > 0
    && isNeuralSpeech(frame) && (state.dipFrames ?? 0) < framesForMs(BARGE_IN_DIP_MS)

  // Frames the assistant is responsible for — everything inside the guard
  // window, and everything under the threshold afterwards — teach the estimate.
  // A frame ABOVE the threshold is candidate USER speech and must never raise
  // the bar, or talking over the assistant would silence the very measurement
  // that is meant to notice it. Above the bar is enough (stage 5): the speech
  // detector needs a frame or two to call a voice speech, and those first loud
  // frames, learned at the fast rise, lifted the bar over the person for good.
  // While ducked the reply is quieter than the estimate describes; learning
  // from it would leave the bar too low for the full-volume reply that follows.
  const learned = !state.playbackActive || aboveBar || inDip || state.ducked
    ? state.echoLevel
    : state.echoLevel + (level - state.echoLevel) * (level > state.echoLevel ? ECHO_RISE_RATE : ECHO_FALL_RATE)
  const echoCeiling = withinGuard ? Math.max(state.echoCeiling ?? 0, learned) : state.echoCeiling ?? learned
  const echoLevel = withinGuard ? learned : Math.min(learned, Math.max(echoCeiling * ECHO_CEILING_RATIO, CODEVALANCHE_VOICE_ABSOLUTE_SPEECH_FLOOR))

  const echoFrames = independentSpeech ? recentEchoFrames(preRoll) : 0
  const clearPath = independentSpeech && !echoFrames
  const onsetFrames = clearPath && state.loudFrames === 0 ? confirmedOnsetFrames(state.preRoll, frame) : 0
  const loudFrames = over ? state.loudFrames + 1 + onsetFrames : inDip ? state.loudFrames : 0
  const dipFrames = inDip ? (state.dipFrames ?? 0) + 1 : 0
  const echoGuardDone = state.echoGuardDone || (hasPlaybackEvidence && !withinGuard)
  const base = { ...state, activity, loudFrames, dipFrames, preRoll, echoLevel, speakingFrames, echoGuardDone, echoCeiling }

  if (!options.bargeIn || !state.speaking) return { state: base, effects: NO_EFFECTS }
  // Two masked frames may occur inside real speech. After more than that,
  // wait for another 40 ms of evidence that the speaker has changed.
  const settleMs = echoFrames > 2 ? 2 * CODEVALANCHE_VOICE_FRAME_MS : 0
  const duckMs = independentSpeech ? Math.min(options.bargeInDuckMs, VERIFIED_DUCK_MS + settleMs) : options.bargeInDuckMs
  const clearStop = clearPath && state.ducked && clearForeground(preRoll)
  const stopMs = independentSpeech ? Math.min(options.bargeInSpeechMs, VERIFIED_STOP_MS + settleMs) : options.bargeInSpeechMs
  const requiredFrames = framesForMs(stopMs)
  const resumedSpeech = state.ducked && independentSpeech && loudFrames < requiredFrames
    && sustainsDuckedSpeech(preRoll, requiredFrames)
  if (!clearStop && loudFrames < requiredFrames && !resumedSpeech) {
    // DUCK, THEN STOP. Speech above the echo first lowers the reply, so the
    // person hears they were noticed; only sustained speech stops it. A short
    // sound brings the volume back and the reply never stopped playing.
    if (!state.ducked && loudFrames >= framesForMs(duckMs)) {
      return { state: { ...base, ducked: true, duckQuietFrames: 0 }, effects: [{ kind: "duck-playback" }] }
    }
    if (state.ducked && loudFrames === 0) {
      const duckQuietFrames = (state.duckQuietFrames ?? 0) + 1
      if (duckQuietFrames >= framesForMs(options.bargeInRecoverMs)) {
        return { state: { ...base, ducked: false, duckQuietFrames: 0 }, effects: [{ kind: "restore-playback" }] }
      }
      return { state: { ...base, duckQuietFrames }, effects: NO_EFFECTS }
    }
    return { state: base.ducked && loudFrames > 0 ? { ...base, duckQuietFrames: 0 } : base, effects: NO_EFFECTS }
  }
  const frames = interruptionFrames(preRoll, independentSpeech, preRollCapacity, options.preRollMs)
  const speechFrames = independentSpeech ? Math.max(loudFrames, frames.filter(verifiedIndependentSpeech).length) : loudFrames
  return interruptCodevalancheVoiceReply(base, frames, speechFrames, { level, echoLevel: state.echoLevel, threshold }, independentSpeech)
}

/**
 * The reply being read is stopped because someone talked over it, and the
 * utterance opens with what they said so far (`frames`). One definition for
 * the two ways there: sustained speech above the reply's echo (above), and,
 * while another voice is known to be in the room, speech that was first
 * checked for whose voice it is (`codevalancheVoiceOwnVoice.ts`).
 */
export function interruptCodevalancheVoiceReply(
  state: CodevalancheVoiceConversationState,
  frames: readonly CodevalancheVoiceFrame[],
  speechFrames: number,
  measured: { readonly level: number; readonly echoLevel: number; readonly threshold: number },
  verifiedOutput = false,
): CodevalancheVoiceConversationStep {
  return {
    state: {
      ...state,
      phase: "listening",
      preRoll: [],
      // The interrupted reply's own opening words are already in the frames,
      // so the utterance starts where the user did, not where we noticed.
      utteranceSeq: (state.utteranceSeq ?? 0) + 1,
      ...(verifiedOutput ? { activity: { ...state.activity, phase: "speech" as const, phaseFrames: 0,
        hasDetectedSpeech: true, silenceFramesSinceSpeech: 0 } } : {}),
      utterance: { frames, speechFrames, trimTo: null, echoSource: state.speaking, seq: (state.utteranceSeq ?? 0) + 1,
        ...(verifiedOutput ? { verifiedOutput: true } : {}) },
      ducked: false,
      duckQuietFrames: 0,
      interrupted: state.speaking,
      speaking: null,
      pendingReplies: [],
      lastRefusal: null,
      echoLevel: 0,
      speakingFrames: 0,
      playbackActive: false,
    },
    effects: [{ kind: "stop-speaking", reason: "barge-in", ...measured }],
  }
}
