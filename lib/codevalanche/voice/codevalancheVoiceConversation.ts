/**
 * Voice mode: the turn-taking machine behind a hands-free conversation.
 *
 * WHAT THIS IS. Dictation already exists: hold a button, speak, get text in the
 * composer. Voice mode is the loop around it — listen without a button, decide
 * when the sentence ENDED, transcribe locally, send, wait for the agent, speak
 * the reply, and start listening again. Every one of those transitions is a
 * place where a naive implementation sends half a sentence, talks over the
 * user, or answers its own voice.
 *
 * WHY A PURE REDUCER. The loop has five phases and about a dozen events, and
 * the interesting cases are timing cases: a pause that is 100 ms too short, a
 * reply that lands while the user is still talking, the assistant's own words
 * arriving back through the microphone 400 ms after it started speaking. None
 * of those can be reached reliably by clicking, and all of them are one line in
 * a test if time advances only by audio frames arriving. So this file owns the
 * decisions and owns no resources: no microphone, no timers, no DOM, no
 * network. The surface (`useCodevalancheVoiceMode`) owns the resources and does
 * exactly what the returned effects say.
 *
 * WHAT IT DELIBERATELY DOES NOT DO.
 * - It does not transcribe. It emits `transcribe` with the frames; the local
 *   whisper engine does the work. Cloud speech is never an option here — the
 *   owner does not pay for speech, and the engine is bundled.
 * - It does not speak. It emits `speak`; the speaker in
 *   `app/studio/_components/codevalancheVoiceHostPlayback.ts` plays the natural voice.
 * - It does not decide whether a voice EXISTS. The surface passes `canSpeak`
 *   with each reply, and a reply that cannot be spoken simply stays on screen
 *   and the loop keeps listening. Degrading to text is a normal path, not an
 *   error path.
 *
 * ---------------------------------------------------------------------------
 * THE STATE DIAGRAM (2026-09-06)
 * ---------------------------------------------------------------------------
 *
 *                     enable(runActive:false)
 *          idle ───────────────────────────────▶ listening ◀──────────┐
 *            ▲          enable(runActive:true)        │               │
 *            │                 └────────────▶ thinking│               │
 *            │ disable (any phase)                 ▲  │ turn ended    │
 *            └─────────────────────────────────────┼──┤ (silence >    │
 *                                                  │  │  turnEnd, and │
 *                                                  │  ▼  speech >     │
 *                                                  │ transcribing     │
 *                                                  │  │  minSpeech)   │
 *                            run-started ──────────┤  │               │
 *                                                  │  │ transcribed   │
 *                                                  └──┤ (non-empty,   │
 *                                                     │  not echo)    │
 *                                                     │  ⇒ effect:send│
 *                                                     ▼               │
 *                                                  thinking           │
 *                                                     │               │
 *                        reply(canSpeak) ─────────────┤               │
 *                                                     ▼               │
 *                                                  speaking ──────────┘
 *                                                     │  speech-ended
 *                                                     │  (no pending reply,
 *                                                     │   no live run)
 *                                                     │
 *                       barge-in (sustained level     │
 *                        above the ECHO floor) ───────┘ ⇒ effect: stop-speaking
 *                                  ▼                     and the utterance opens
 *                              listening                 with `interrupted` set
 *
 * EVENTS. enable, disable, frame, transcribed, transcription-failed,
 * run-started, run-ended, reply, speech-ended, reply-timeout.
 * EFFECTS. transcribe(frames), send(text), speak(replyId,text,resume),
 * stop-speaking(reason, measured levels).
 *
 * THE RETURN PATHS, so the loop is hands-free. Every exit from `speaking` and
 * from `transcribing` lands on `listening` or on `thinking`, and `thinking`
 * leaves on a reply or on `reply-timeout`. There is no phase the user has to
 * press a button to leave; the only button is the one that ends the mode.
 *
 * BARGE-IN IS MEASURED AGAINST THE ASSISTANT, NOT AGAINST THE ROOM. See
 * `reduceCodevalancheVoiceSpeakingFrame` (codevalancheVoiceConversationEcho.ts) for the rule and the defect that forced it: with a
 * room-relative threshold, the assistant's own voice leaking into the
 * microphone interrupted every reply after ~290 ms of audio.
 */

import {
  CODEVALANCHE_VOICE_FRAME_MS,
  type CodevalancheVoiceFrame,
} from "./codevalancheVoiceAudioFrames.ts"
import {
  CODEVALANCHE_VOICE_CONVERSATION_DEFAULT_OPTIONS,
  CODEVALANCHE_VOICE_FIRST_LIVE_LOOK_SPEECH_MS,
  type CodevalancheVoiceConversationOptions,
} from "./codevalancheVoiceConversationOptions.ts"
export * from "./codevalancheVoiceConversationOptions.ts"
import { yieldsVoiceFloor, sameVoiceOrigin, type VoiceAnswerOrigin } from "./codevalancheVoiceInterruption.ts"
import { assessCodevalancheLiveDictationText } from "./codevalancheVoiceLiveDictation.ts"
import {
  CODEVALANCHE_VOICE_ACTIVITY_INITIAL_STATE,
  CODEVALANCHE_VOICE_SPEECH_ATTACK_FRAMES,
  CODEVALANCHE_VOICE_ABSOLUTE_SPEECH_FLOOR,
  hasCodevalancheVoiceNeuralAttack,
  hasCodevalancheVoiceTurnEnded,
  reduceCodevalancheVoiceActivity,
  type CodevalancheVoiceActivityState,
} from "./codevalancheVoiceActivityDetection.ts"
import { isCodevalancheVoiceSelfEcho } from "./codevalancheVoiceSpeechSynthesis.ts"
import {
  endsWithoutCodevalancheVoiceClosingMark,
  isCodevalancheVoiceShortOpeningPartial,
} from "./codevalancheVoiceTurnEnd.ts"
import { roseAboveCodevalancheVoiceRoom } from "./codevalancheVoiceHearingPreview.ts"
import { CODEVALANCHE_VOICE_ECHO_GUARD_PASSED, CODEVALANCHE_VOICE_VERIFIED_ACTIVITY, keepsCodevalancheVoiceEchoGuard, reduceCodevalancheVoiceCueFrame, reduceCodevalancheVoiceSpeakingFrame } from "./codevalancheVoiceConversationEcho.ts"

/**
 * The five states a user can see. Naming them here rather than deriving them in
 * the component is what lets the composer badge and the live row agree: one
 * machine, one label, no second opinion about whether we are listening.
 */
export type CodevalancheVoiceConversationPhase =
  | "idle"
  | "listening"
  | "transcribing"
  | "thinking"
  | "speaking"

/** Why the loop refused to send something. Shown to the user; never silent. */
export type CodevalancheVoiceConversationRefusal =
  | "too-short"
  | "empty-transcript"
  | "transcription-failed"
  | "self-echo"
  /** One word longer than the speech heard could hold: noise the decoder named. */
  | "lone-fragment" | "other-voice" // another voice than the person's (`codevalancheVoiceOwnVoice.ts`)

/** How long after a reply finishes speaking its text stays eligible as a post-playback self-echo match. */
export const CODEVALANCHE_VOICE_RECENT_SPOKEN_WINDOW_MS = 6_000
/** Short acoustic tail after playback stops during which frames tagged `echo` never open a new turn. */
export const CODEVALANCHE_VOICE_POST_SPEECH_TAIL_MS = 350

export type CodevalancheVoiceConversationUtterance = {
  /** This speaker was already distinguished from the rendered voice at the quieter barge-in floor. */
  readonly verifiedOutput?: boolean
  readonly echoSource?: CodevalancheVoiceConversationState["interrupted"]
  readonly frames: readonly CodevalancheVoiceFrame[]
  /** Frames the detector called speech. Only these count toward `minSpeechMs`. */
  readonly speechFrames: number
  /** Counts from the early live estimate and from matching source PCM must never be added together. */
  readonly liveSpeechFrames?: number
  readonly analyzedSpeechFrames?: number
  readonly analyzedThroughFrame?: number
  /** First low-scoring batch whose room sound the preceding live estimate counted as speech. */
  readonly quietBatch?: { readonly first: number; readonly end: number }
  /**
   * Where the last word ended, so the trailing pause is not shipped to the
   * engine. Null while speech is live; re-armed each time speech stops.
   */
  readonly trimTo: number | null
  /** Which utterance this is, so a late partial transcript is not misapplied. */
  readonly seq?: number
  /** End of the audio sent for this pause. Cleared the instant speech resumes. */
  readonly pauseThroughFrame?: number
  readonly earlyPause?: boolean
  /** The ordinary reread inherits the original pause's sensitive return guard. */
  readonly recheckingEarlyPause?: boolean
  readonly policyAfterQuietMs?: number
  readonly waitForReturnThrough?: number
  /** The latest partial transcript, while no speech has followed it. */
  readonly partialText?: string | null
  readonly partialLanguage?: string | null
  readonly partialLanguageConfidence?: number | null
  /** The words so far from the latest partial of either kind, kept while speech goes on. */
  readonly liveText?: string | null
  /** A finished phrase after speech resumed. Never evidence for sending or endpoint timing. */
  readonly pausePreview?: string
  /** End of the newest audio already shown. An older preview must not roll the words back. */
  readonly liveThroughFrame?: number
  /** How many frames the utterance had when the last live partial was asked for. */
  readonly liveRequestedAt?: number
}

/**
 * The short sentence the loop says itself (the acknowledgement, "still
 * working", "I'll pass it on"). `expected` from the moment it is asked for to
 * the moment audio starts; `playing` while it sounds.
 */
export type CodevalancheVoiceConversationCuePhase = "none" | "expected" | "playing"

/** One identity from the spoken endpoint through a held transcript and its eventual admission. */
export type CodevalancheVoiceTurnSubmission = { readonly turn: number; readonly submissionToken: string }
type TurnText = { readonly text: string; readonly capturedAt?: string; readonly submission?: CodevalancheVoiceTurnSubmission }

export type CodevalancheVoiceConversationSpokenReply = {
  readonly answer?: VoiceAnswerOrigin
  readonly replyId: string
  readonly text: string
}

export type CodevalancheVoiceConversationState = {
  readonly phase: CodevalancheVoiceConversationPhase
  readonly pendingTranscriptions: number
  readonly activity: CodevalancheVoiceActivityState
  readonly utterance: CodevalancheVoiceConversationUtterance | null
  /** Rolling buffer of the most recent frames while no utterance is open. */
  readonly preRoll: readonly CodevalancheVoiceFrame[]
  /** Consecutive frames the detector called loud. Drives barge-in. */
  readonly loudFrames: number; readonly dipFrames?: number // a dip held inside a barge-in count (stage 5)
  /**
   * What the assistant's own playback is currently measuring at the microphone.
   * Zero unless `phase === "speaking"`. Exposed on the state rather than hidden
   * in a closure because the surface traces it: "why did it not stop when I
   * talked" and "why did it stop when I did not" are the same question asked
   * from two sides, and both are answered by this number next to the frame's.
   */
  readonly echoLevel: number
  /** Whether audio has actually started, rather than still being synthesized. */
  readonly playbackActive: boolean
  /** Stays true across sentence gaps of this reply only. */
  readonly playbackStarted?: boolean
  /** Frames since actual playback started. Gates the echo guard window. */
  readonly speakingFrames: number
  readonly echoGuardDone?: boolean // this reply's echo is measured: later sentences keep it, no new guard
  readonly echoCeiling?: number // the loudest echo the guard measured; the estimate stays under 2x it
  readonly lastRefusal: CodevalancheVoiceConversationRefusal | null
  /** A run is live right now. */
  readonly runActive: boolean
  /** A transcript was sent and no run has started yet. */
  readonly awaitingRun: boolean
  /** The reply currently being spoken, so barge-in knows what it stopped. */
  readonly speaking: CodevalancheVoiceConversationSpokenReply | null
  /** A reply the user talked over. Resumed on a false alarm or an echo. */
  readonly interrupted: (CodevalancheVoiceConversationSpokenReply & {
    /** Keep echo evidence after mute, without allowing a false alarm to speak. */
    readonly resumeSuppressed?: boolean
  }) | null
  /** Replies that arrived while the assistant was already speaking. */
  readonly pendingReplies: readonly CodevalancheVoiceConversationSpokenReply[]
  readonly redirect?: { readonly runId: string; readonly steerId: string }
  /**
   * Every reply id the loop has already made a decision about — spoken,
   * queued, skipped, or present before voice mode was switched on. The surface
   * re-derives "the newest reply" on every render, so without this a single
   * reply would be spoken once per render.
   */
  readonly settledReplyIds: readonly string[]
  /** Counts utterances, for `utterance.seq`. */
  readonly utteranceSeq?: number
  /** The assistant's voice is lowered because someone may be talking over it. */
  readonly ducked?: boolean
  /** Quiet frames since the duck, counting toward `bargeInRecoverMs`. */
  readonly duckQuietFrames?: number
  readonly cue?: CodevalancheVoiceConversationCuePhase
  /** Frames since the cue's audio started. Gates `cueGuardMs`. */
  readonly cueFrames?: number
  /**
   * The person kept talking right after a turn ended (over the
   * acknowledgement, or before it sounded). The turn's transcript waits in
   * `held` and goes out joined with what they say next.
   */
  readonly joining?: boolean
  /** A reply that just finished speaking, kept briefly so trailing room echo cannot self-prompt. */
  readonly recentSpoken?: { readonly text: string; readonly framesSinceEnd: number } | null
  /** A transcript that waits for the cue to end, or for the joined utterance. */
  readonly held?: TurnText | null; readonly voice?: import("./codevalancheVoiceOwnVoice.ts").CodevalancheVoiceOwnVoiceTurns
}

export const CODEVALANCHE_VOICE_CONVERSATION_IDLE_STATE: CodevalancheVoiceConversationState = {
  phase: "idle",
  pendingTranscriptions: 0,
  activity: CODEVALANCHE_VOICE_ACTIVITY_INITIAL_STATE,
  utterance: null,
  preRoll: [],
  loudFrames: 0,
  echoLevel: 0,
  speakingFrames: 0,
  playbackActive: false,
  lastRefusal: null,
  runActive: false,
  awaitingRun: false,
  speaking: null,
  interrupted: null,
  pendingReplies: [],
  settledReplyIds: [],
  utteranceSeq: 0,
  ducked: false,
  duckQuietFrames: 0,
  cue: "none",
  cueFrames: 0,
  joining: false,
  held: null,
}

export type CodevalancheVoiceConversationEvent =
  | { readonly kind: "enable"; readonly runActive: boolean; readonly knownReplyIds: readonly string[] }
  | { readonly kind: "disable" }
  | { readonly kind: "frame"; readonly frame: CodevalancheVoiceFrame }
  | { readonly kind: "analyzed-frames"; readonly samples: readonly Int16Array[]; readonly probability: number }
  | (TurnText & { readonly kind: "transcribed"; readonly echoSource?: CodevalancheVoiceConversationState["interrupted"]
      /** How long the detector heard speech in this clip (the `transcribe` effect's `speechMs`). */
      readonly speechMs?: number })
  | { readonly kind: "pause-preview"; readonly seq: number; readonly throughFrame: number; readonly text: string }
  | { readonly kind: "transcription-failed"; readonly echoSource?: CodevalancheVoiceConversationState["interrupted"] }
  | { readonly kind: "run-started" }
  | { readonly kind: "run-ended" }
  | { readonly kind: "reply"; readonly replyId: string; readonly text: string; readonly canSpeak: boolean; readonly answer?: VoiceAnswerOrigin }
  | { readonly kind: "redirect-routed"; readonly runId: string; readonly steerId: string }
  | { readonly kind: "speech-ended" }
  | { readonly kind: "playback-started" }
  | { readonly kind: "playback-stopped" }
  | { readonly kind: "speech-muted" }
  /** The agent produced nothing in a reasonable time; stop waiting silently. */
  | { readonly kind: "reply-timeout" }
  /** What the person said so far in the utterance numbered `seq`. */
  | {
      readonly kind: "partial-transcribed"
      readonly seq: number
      readonly throughFrame: number
      readonly text: string
      readonly language?: string | null
      readonly confidence?: number | null
      /** False for a live partial asked for mid-speech; absent or true for one at a pause. */
      readonly pause?: boolean
      readonly policyAfterQuietMs?: number
    }
  /** A cue was asked for outside `acknowledge` ("still working", "I'll pass it on"). */
  | { readonly kind: "cue-requested" }
  /** The cue's audio actually started. */
  | { readonly kind: "cue-started" }
  /** The cue ended, was stopped, or will not play at all. */
  | { readonly kind: "cue-ended" } | import("./codevalancheVoiceOwnVoice.ts").CodevalancheVoiceOwnVoiceEvent

export type CodevalancheVoiceConversationEffect =
  | {
      readonly kind: "transcribe"
      readonly frames: readonly CodevalancheVoiceFrame[]
      /** How long the detector heard speech in `frames`; handed back with the transcript. */
      readonly speechMs?: number
      readonly echoSource?: CodevalancheVoiceConversationState["interrupted"]
      /** No speech followed this exact pause. Its text or its matching in-flight decode can supply the final. */
      readonly fromPartial?: { readonly seq: number; readonly throughFrame: number; readonly text: string | null; readonly language?: string; readonly confidence?: number }
    }
  | (TurnText & { readonly kind: "send" })
  | {
      readonly kind: "speak"
      readonly replyId: string
      readonly text: string
      /** True when this is the tail of a reply the user talked over. */
      readonly resume: boolean
    }
  | {
      readonly kind: "stop-speaking"
      /** Why the reply was cut. The surface traces it; the UI ignores it. */
      readonly reason: "barge-in" | "disabled"
      /** The frame's own level, and what it was judged against. Zero for "disabled". */
      readonly level: number
      readonly echoLevel: number
      readonly threshold: number
    }
  /** Transcribe what was said so far, at a pause, without ending the turn. */
  | { readonly kind: "transcribe-partial"; readonly seq: number; readonly frames: readonly CodevalancheVoiceFrame[]; readonly pause: boolean; readonly early?: boolean; readonly recheck?: boolean }
  /**
   * The turn just ended: say a short acknowledgement now. `runActive` tells the
   * surface the words go to an agent that is already working (steered or
   * queued), where the surface says something else once it knows which.
   */
  | { readonly kind: "acknowledge"; readonly runActive: boolean }
  /** The person is talking over the cue: silence it now. */
  | { readonly kind: "stop-cue" }
  /** Lower the assistant's voice (someone may be talking over it), or restore it. */
  | { readonly kind: "duck-playback" }
  | { readonly kind: "restore-playback" } | import("./codevalancheVoiceOwnVoice.ts").CodevalancheVoiceOwnVoiceEffect

export type CodevalancheVoiceConversationStep = {
  readonly state: CodevalancheVoiceConversationState
  readonly effects: readonly CodevalancheVoiceConversationEffect[]
}

const NO_EFFECTS: readonly CodevalancheVoiceConversationEffect[] = []
export const CODEVALANCHE_VOICE_MAX_PENDING_TRANSCRIPTIONS = 3

function framesForMs(ms: number): number {
  return Math.max(1, Math.round(ms / CODEVALANCHE_VOICE_FRAME_MS))
}

function unchanged(state: CodevalancheVoiceConversationState): CodevalancheVoiceConversationStep {
  return { state, effects: NO_EFFECTS }
}

/** Back to listening with a detector that has forgotten the previous room. */
function listeningAgain(
  state: CodevalancheVoiceConversationState,
  refusal: CodevalancheVoiceConversationRefusal | null,
): CodevalancheVoiceConversationState {
  return {
    ...state,
    phase: "listening",
    activity: CODEVALANCHE_VOICE_ACTIVITY_INITIAL_STATE,
    utterance: null,
    preRoll: [],
    loudFrames: 0,
    echoLevel: 0,
    speakingFrames: 0,
    playbackActive: false,
    lastRefusal: refusal,
    speaking: null,
    ducked: false,
    duckQuietFrames: 0,
  }
}

/**
 * Start speaking a reply.
 *
 * Resets the detector AND the echo estimate, because the room is about to
 * contain a loudspeaker. Recalibrating the detector alone is what shipped and
 * what failed: the calibration window (~200 ms) elapses BEFORE the speech
 * engine has produced a sound, so the floor it learns is the quiet room and the
 * reply's own first syllable clears it. The echo estimate below, and the guard
 * window that protects it, are the half that was missing.
 */
function speakingReply(
  state: CodevalancheVoiceConversationState,
  reply: CodevalancheVoiceConversationSpokenReply,
  resume: boolean,
  refusal: CodevalancheVoiceConversationRefusal | null,
): CodevalancheVoiceConversationStep {
  return {
    state: {
      ...state,
      phase: "speaking",
      activity: CODEVALANCHE_VOICE_ACTIVITY_INITIAL_STATE,
      utterance: null,
      preRoll: [],
      loudFrames: 0,
      echoLevel: 0,
      speakingFrames: 0,
      playbackActive: false,
      playbackStarted: false,
      lastRefusal: refusal,
      speaking: reply,
      interrupted: null,
      echoGuardDone: false, echoCeiling: 0,
      // The reply takes over from any cue: the surface silences it.
      cue: "none",
      cueFrames: 0,
      ducked: false,
      duckQuietFrames: 0,
    },
    effects: [{ kind: "speak", replyId: reply.replyId, text: reply.text, resume }],
  }
}

export function refuseCodevalancheVoiceUtterance(
  state: CodevalancheVoiceConversationState,
  refusal: CodevalancheVoiceConversationRefusal,
): CodevalancheVoiceConversationStep {
  if (state.interrupted && !state.interrupted.resumeSuppressed) {
    return speakingReply(state, state.interrupted, true, refusal)
  }
  return { state: { ...listeningAgain(state, refusal), interrupted: null }, effects: NO_EFFECTS }
}

export function speakPendingCodevalancheVoiceReply(step: CodevalancheVoiceConversationStep): CodevalancheVoiceConversationStep {
  // A real send is the first point past noise, echo, continuation and the
  // acknowledgement hold. Retire only the overlapping ordinary answer. Its
  // settled ids prevent a later snapshot from resurrecting it.
  let state = step.state
  const newest = state.pendingReplies.findLast(reply => reply.answer)?.answer
  if (newest && step.effects.some(e => e.kind === "send" && yieldsVoiceFloor(e.text))) {
    state = { ...state, pendingReplies: state.pendingReplies.filter(r => !sameVoiceOrigin(r.answer, newest)) }
    step = { ...step, state }
  }
  if (state.phase === "idle" || state.phase === "speaking" || state.utterance || state.pendingTranscriptions > 0 || state.joining) return step
  const [next, ...rest] = state.pendingReplies
  if (!next) return step
  const speaking = speakingReply({ ...state, pendingReplies: rest }, next, false, state.lastRefusal)
  return { state: speaking.state, effects: [...step.effects, ...speaking.effects] }
}

/**
 * Letters per second of heard speech no one reaches. People say about 10 to 18
 * letters a second, in any alphabet; a lone word that needs more than this was
 * not said, it is what the decoder made of noise. Language-free on purpose: no
 * word list, only the word's length against the time it was heard.
 */
export const CODEVALANCHE_VOICE_LONE_FRAGMENT_LETTERS_PER_SECOND = 22

/** A single word (no space inside) longer than `speechMs` of speech could hold. */
export function isCodevalancheVoiceLoneFragment(text: string, speechMs: number | undefined): boolean {
  if (typeof speechMs !== "number" || !(speechMs > 0)) return false
  const words = text.trim().split(/\s+/u).filter(Boolean)
  if (words.length !== 1) return false
  const letters = Array.from(words[0]!.replace(/[^\p{L}\p{N}]/gu, "")).length
  return letters > 0 && letters / (speechMs / 1000) > CODEVALANCHE_VOICE_LONE_FRAGMENT_LETTERS_PER_SECOND
}

function refuseTranscription(state: CodevalancheVoiceConversationState, refusal: CodevalancheVoiceConversationRefusal): CodevalancheVoiceConversationStep {
  if (state.utterance || state.pendingTranscriptions > 0) return { state: { ...state, lastRefusal: refusal }, effects: NO_EFFECTS }
  return speakPendingCodevalancheVoiceReply(refuseCodevalancheVoiceUtterance(state, refusal))
}

function pushPreRoll(
  preRoll: readonly CodevalancheVoiceFrame[],
  frame: CodevalancheVoiceFrame,
  capacity: number,
): readonly CodevalancheVoiceFrame[] {
  const next = [...preRoll, frame]
  return next.length > capacity ? next.slice(next.length - capacity) : next
}

/**
 * One event in, one step out. Total over `(state, event)`: an event that does
 * not apply to the current phase returns the SAME state object, so a surface
 * can use identity to skip a render.
 */
export function reduceCodevalancheVoiceConversation(
  state: CodevalancheVoiceConversationState,
  event: CodevalancheVoiceConversationEvent,
  options: CodevalancheVoiceConversationOptions = CODEVALANCHE_VOICE_CONVERSATION_DEFAULT_OPTIONS,
): CodevalancheVoiceConversationStep {
  return releaseHeldTranscript(reduceEvent(state, event, options), options)
}

/**
 * A transcript held for the cue or for a joined utterance goes out as soon as
 * neither is in the way any more. Checked after every event, so no path that
 * ends a cue or a continuation can forget it.
 */
function releaseHeldTranscript(step: CodevalancheVoiceConversationStep, options: CodevalancheVoiceConversationOptions): CodevalancheVoiceConversationStep {
  let state = step.state
  if (!state.held) return step
  // The continuation is over (sent, refused or never transcribed): stop waiting for it.
  if (state.joining && !state.utterance && state.pendingTranscriptions === 0) state = { ...state, joining: false }
  const cue = state.cue ?? "none"
  // Only after the normal end-of-turn silence and a final transcript.
  // Leave the full continuation window for fragments, commands and steers.
  const question = !state.runActive && !state.awaitingRun && state.pendingTranscriptions === 0
    && /[?？؟]$/u.test(state.held!.text)
  const holdMs = question ? Math.min(options.cueHoldMs, Math.max(160, options.cueGuardMs + 60)) : options.cueHoldMs
  const heldLongEnough = cue === "playing" && !state.utterance && state.loudFrames === 0
    && (state.cueFrames ?? 0) >= Math.ceil(holdMs / CODEVALANCHE_VOICE_FRAME_MS)
  if (state.joining || (cue !== "none" && !heldLongEnough)) return state === step.state ? step : { ...step, state }
  const held = state.held!
  return speakPendingCodevalancheVoiceReply({
    state: {
      ...state,
      held: null,
      phase: state.phase === "listening" && !state.utterance ? "thinking" : state.phase,
      awaitingRun: true,
    },
    effects: [...step.effects, { kind: "send", ...held }],
  })
}

function reduceEvent(
  state: CodevalancheVoiceConversationState,
  event: CodevalancheVoiceConversationEvent,
  options: CodevalancheVoiceConversationOptions,
): CodevalancheVoiceConversationStep {
  switch (event.kind) {
    case "enable": {
      return {
        state: {
          ...CODEVALANCHE_VOICE_CONVERSATION_IDLE_STATE,
          phase: event.runActive ? "thinking" : "listening",
          runActive: event.runActive,
          settledReplyIds: [...event.knownReplyIds],
        },
        effects: NO_EFFECTS,
      }
    }

    case "disable": {
      if (state.phase === "idle") return unchanged(state)
      return {
        state: CODEVALANCHE_VOICE_CONVERSATION_IDLE_STATE,
        effects: state.phase === "speaking"
          ? [{ kind: "stop-speaking", reason: "disabled", level: 0, echoLevel: 0, threshold: 0 }]
          : NO_EFFECTS,
      }
    }

    case "frame": {
      // The continuation window runs from audible playback, including the
      // part heard while the original utterance is still being finalized.
      let timed = state.cue === "playing" ? { ...state, cueFrames: (state.cueFrames ?? 0) + 1 } : state
      if (timed.recentSpoken && timed.phase !== "speaking") {
        const nextAge = timed.recentSpoken.framesSinceEnd + 1
        const recentSpoken = nextAge <= framesForMs(CODEVALANCHE_VOICE_RECENT_SPOKEN_WINDOW_MS)
          ? { ...timed.recentSpoken, framesSinceEnd: nextAge }
          : null
        timed = { ...timed, recentSpoken }
      }
      return reduceFrame(timed, event.frame, options)
    }
    case "analyzed-frames":
      return reduceAnalyzedFrames(state, event, options)

    case "transcribed": {
      if (state.phase === "idle" || state.pendingTranscriptions === 0) return unchanged(state)
      const settled = { ...state, pendingTranscriptions: state.pendingTranscriptions - 1 }
      const echoSource = Object.hasOwn(event, "echoSource") ? event.echoSource : state.interrupted
      const text = event.text.trim()
      if (!text) {
        return refuseTranscription({ ...settled, interrupted: echoSource ?? null }, "empty-transcript")
      }
      // A lone word the speech heard could not have held ("Accommodation"
      // from a third of a second of a chair or a breath): the decoder named
      // noise. Nothing is sent and the person just keeps talking.
      if (isCodevalancheVoiceLoneFragment(text, event.speechMs)) {
        return refuseTranscription({ ...settled, interrupted: echoSource ?? null }, "lone-fragment")
      }
      // The reply came back through the microphone. Sending it would make the
      // assistant answer itself, which is how a voice loop runs away.
      //
      // Two thresholds, because this utterance began by INTERRUPTING a reply
      // and so gets a stricter reading than a transcript would elsewhere: the
      // ordinary fuzzy match for a normal-length sentence, plus an exact match
      // for a two- or three-word fragment, which the fuzzy rule refuses to
      // judge at all. That short case is the one the barge-in defect produced
      // by the hundred — a third of a second of the reply's own opening words.
      if (
        echoSource
        && (
          isCodevalancheVoiceSelfEcho(text, echoSource.text)
          || isCodevalancheVoiceSelfEcho(text, echoSource.text, { minWords: 2, ratio: 1 })
        )
      ) {
        return refuseTranscription({ ...settled, interrupted: echoSource }, "self-echo")
      }
      if (
        state.recentSpoken
        && (
          isCodevalancheVoiceSelfEcho(text, state.recentSpoken.text)
          || isCodevalancheVoiceSelfEcho(text, state.recentSpoken.text, { minWords: 2, ratio: 1 })
        )
      ) {
        return refuseTranscription({ ...settled, interrupted: null }, "self-echo")
      }
      // The acknowledgement is still sounding, or the person kept talking:
      // the words wait, and a continuation goes out joined to them.
      const words: TurnText = { text, ...(event.capturedAt ? { capturedAt: event.capturedAt } : {}), ...(event.submission ? { submission: event.submission } : {}) }
      if (state.joining || (state.cue ?? "none") !== "none") {
        const held = state.held
          ? { ...state.held, text: `${state.held.text} ${text}` }
          : words
        const joined = Boolean(state.held && state.joining)
        return {
          state: {
            ...settled,
            phase: state.utterance ? "listening" : settled.pendingTranscriptions > 0 ? "transcribing" : "thinking",
            lastRefusal: null,
            interrupted: null,
            speaking: null,
            held,
            joining: joined ? false : state.joining,
          },
          effects: NO_EFFECTS,
        }
      }
      return speakPendingCodevalancheVoiceReply({
        state: {
          ...settled,
          phase: state.utterance ? "listening" : settled.pendingTranscriptions > 0 ? "transcribing" : "thinking",
          lastRefusal: null,
          awaitingRun: true,
          interrupted: null,
          speaking: null,
        },
        effects: [{ kind: "send", ...words }],
      })
    }

    case "transcription-failed": {
      if (state.phase === "idle" || state.pendingTranscriptions === 0) return unchanged(state)
      return refuseTranscription({ ...state, pendingTranscriptions: state.pendingTranscriptions - 1, interrupted: Object.hasOwn(event, "echoSource") ? event.echoSource ?? null : state.interrupted }, "transcription-failed")
    }

    case "run-started": {
      if (state.phase === "idle") return unchanged(state)
      const base = { ...state, runActive: true, awaitingRun: false }
      if (state.phase === "listening" && !state.utterance && state.pendingTranscriptions === 0) {
        return {
          state: {
            ...base,
            phase: "thinking",
            activity: CODEVALANCHE_VOICE_ACTIVITY_INITIAL_STATE,
            utterance: null,
            preRoll: [],
            loudFrames: 0,
            echoLevel: 0,
            speakingFrames: 0,
            playbackActive: false,
          },
          effects: NO_EFFECTS,
        }
      }
      return { state: base, effects: NO_EFFECTS }
    }

    case "run-ended": {
      if (state.phase === "idle") return unchanged(state)
      if (!state.runActive) return unchanged(state)
      return { state: { ...state, runActive: false }, effects: NO_EFFECTS }
    }

    case "redirect-routed":
      if (state.phase === "idle") return unchanged(state)
      return { state: { ...state, redirect: { runId: event.runId, steerId: event.steerId } }, effects: NO_EFFECTS }

    case "reply":
      return reduceReply(state, event)

    case "playback-started":
    case "playback-stopped": {
      if (state.phase !== "speaking") return unchanged(state)
      return {
        state: {
          ...state,
          playbackActive: event.kind === "playback-started",
          playbackStarted: event.kind === "playback-started" || state.playbackStarted,
          speakingFrames: event.kind === "playback-started" && keepsCodevalancheVoiceEchoGuard(state) ? CODEVALANCHE_VOICE_ECHO_GUARD_PASSED : 0,
          // Keep the measured speaker level through sentence gaps and into the next sentence (stage 5).
          echoLevel: event.kind === "playback-started" && !keepsCodevalancheVoiceEchoGuard(state) ? 0 : state.echoLevel,
          loudFrames: 0,
          preRoll: [],
          activity: event.kind === "playback-started" && keepsCodevalancheVoiceEchoGuard(state) ? state.activity : CODEVALANCHE_VOICE_ACTIVITY_INITIAL_STATE,
        },
        effects: NO_EFFECTS,
      }
    }

    case "speech-muted": {
      if (state.phase === "idle") return unchanged(state)
      const base = {
        ...state,
        speaking: null,
        interrupted: state.interrupted || state.speaking ? { ...(state.interrupted ?? state.speaking)!, resumeSuppressed: true } : null,
        pendingReplies: [],
      }
      if (state.phase !== "speaking") return { state: base, effects: NO_EFFECTS }
      const listening = listeningAgain(base, state.lastRefusal)
      return {
        state: { ...listening, phase: state.runActive || state.awaitingRun ? "thinking" : "listening" },
        effects: NO_EFFECTS,
      }
    }

    case "speech-ended": {
      if (state.phase !== "speaking") return unchanged(state)
      const recentSpoken = state.speaking?.text
        ? { text: state.speaking.text, framesSinceEnd: 0 }
        : state.recentSpoken ?? null
      const [next, ...rest] = state.pendingReplies
      if (next) {
        const step = speakingReply({ ...state, pendingReplies: rest, recentSpoken }, next, false, state.lastRefusal)
        return step
      }
      if (state.runActive || state.awaitingRun) {
        return {
          state: {
            ...state,
            phase: "thinking",
            activity: CODEVALANCHE_VOICE_ACTIVITY_INITIAL_STATE,
            preRoll: [],
            loudFrames: 0,
            echoLevel: 0,
            speakingFrames: 0,
            speaking: null,
            playbackActive: false,
            interrupted: null,
            recentSpoken,
          },
          effects: NO_EFFECTS,
        }
      }
      return {
        state: { ...listeningAgain(state, state.lastRefusal), interrupted: null, recentSpoken },
        effects: NO_EFFECTS,
      }
    }

    case "reply-timeout": {
      // The run signal is trusted over the timer: a long build is not a stall.
      if (state.phase !== "thinking") return unchanged(state)
      if (state.runActive) return unchanged(state)
      return {
        state: { ...listeningAgain(state, state.lastRefusal), awaitingRun: false },
        effects: NO_EFFECTS,
      }
    }

    case "pause-preview": {
      const open = state.utterance
      if (!open || open.seq !== event.seq || open.liveText || open.partialText || open.pausePreview
        || event.throughFrame >= open.frames.length || open.pauseThroughFrame !== undefined) return unchanged(state)
      const text = event.text.trim()
      const duration = event.throughFrame * CODEVALANCHE_VOICE_FRAME_MS
      if (!text || duration < 1_000 || assessCodevalancheLiveDictationText(text, duration, null, "conversation") === "suspect") return unchanged(state)
      return { state: { ...state, utterance: { ...open, pausePreview: text } }, effects: NO_EFFECTS }
    }

    case "partial-transcribed": {
      const utterance = state.utterance
      // Only for the utterance it was asked for, and only while no new speech has made it out of date.
      if (state.phase === "idle" || !utterance || utterance.seq !== event.seq
        || event.throughFrame < (utterance.liveThroughFrame ?? 0)) return unchanged(state)
      const text = event.text.trim()
      if (event.pause !== false && event.throughFrame !== utterance.pauseThroughFrame) return unchanged(state)
      if (event.pause === false) {
        // A shortened decode can lose the opening or loop while speech continues.
        // Keep the visible words until the next readable preview or full decode.
        const durationMs = event.throughFrame * CODEVALANCHE_VOICE_FRAME_MS
        if (!text || assessCodevalancheLiveDictationText(text, durationMs, utterance.liveText ?? null, "conversation") === "suspect") return unchanged(state)
      }
      const accepted = { ...utterance, liveText: text, liveThroughFrame: event.throughFrame }
      return {
        state: { ...state, utterance: event.pause === false ? accepted : { ...accepted, partialText: text, partialLanguage: event.language ?? null, partialLanguageConfidence: event.confidence,
          policyAfterQuietMs: utterance.earlyPause ? event.policyAfterQuietMs : undefined } },
        effects: NO_EFFECTS,
      }
    }

    case "cue-requested": {
      if (state.phase === "idle" || state.phase === "speaking" || (state.cue ?? "none") !== "none") return unchanged(state)
      return { state: { ...state, cue: "expected", cueFrames: 0 }, effects: NO_EFFECTS }
    }

    case "cue-started": {
      if ((state.cue ?? "none") === "none" || state.phase === "speaking") return unchanged(state)
      return { state: { ...state, cue: "playing", cueFrames: 0, echoLevel: 0, loudFrames: 0 }, effects: NO_EFFECTS }
    }

    case "cue-ended": {
      if ((state.cue ?? "none") === "none") return unchanged(state)
      const quiet = state.phase === "speaking" ? {} : { echoLevel: 0, loudFrames: 0 }
      return { state: { ...state, ...quiet, cue: "none", cueFrames: 0 }, effects: NO_EFFECTS }
    }

    default:
      return unchanged(state)
  }
}

function reduceReply(
  state: CodevalancheVoiceConversationState,
  event: Extract<CodevalancheVoiceConversationEvent, { kind: "reply" }>,
): CodevalancheVoiceConversationStep {
  if (state.phase === "idle") return unchanged(state)
  const redirect = state.redirect
  if (redirect && event.answer?.runId === redirect.runId && event.answer.beforeSteer === redirect.steerId
    && !event.answer.takenSteerIds?.includes(redirect.steerId)) {
    if (state.settledReplyIds.includes(event.replyId) && !state.pendingReplies.some(r => r.replyId === event.replyId)) return unchanged(state)
    return { state: { ...state, pendingReplies: state.pendingReplies.filter(r => r.replyId !== event.replyId),
      settledReplyIds: [...new Set([...state.settledReplyIds, event.replyId])] }, effects: NO_EFFECTS }
  }
  if (state.settledReplyIds.includes(event.replyId)) {
    // Admission is once-only; an unread queued reply still follows its text.
    if (!state.pendingReplies.some(reply => reply.replyId === event.replyId && (reply.text !== event.text || !sameVoiceOrigin(reply.answer, event.answer)))) return unchanged(state)
    return { state: { ...state, pendingReplies: state.pendingReplies.map(reply =>
      reply.replyId === event.replyId ? { ...reply, text: event.text, answer: event.answer } : reply) }, effects: NO_EFFECTS }
  }

  const settledReplyIds = [...state.settledReplyIds, event.replyId]
  const reply: CodevalancheVoiceConversationSpokenReply = { replyId: event.replyId, text: event.text, ...(event.answer ? { answer: event.answer } : {}) }

  // No voice on this machine: the reply is on screen, and the loop keeps going.
  if (!event.canSpeak) {
    const settled = { ...state, settledReplyIds, awaitingRun: false }
    if (state.phase === "thinking" && !state.runActive) {
      return { state: listeningAgain(settled, state.lastRefusal), effects: NO_EFFECTS }
    }
    return { state: settled, effects: NO_EFFECTS }
  }

  if (state.phase === "speaking") {
    return {
      state: { ...state, settledReplyIds, pendingReplies: [...state.pendingReplies, reply], awaitingRun: false },
      effects: NO_EFFECTS,
    }
  }

  // Mid-sentence, or waiting for the engine: do not talk over the user.
  if (state.pendingTranscriptions > 0 || state.phase === "transcribing" || (state.phase === "listening" && state.utterance) || state.joining) {
    return {
      state: { ...state, settledReplyIds, pendingReplies: [...state.pendingReplies, reply], awaitingRun: false },
      effects: NO_EFFECTS,
    }
  }

  return speakingReply({ ...state, settledReplyIds, awaitingRun: false }, reply, false, state.lastRefusal)
}

/** Match the asynchronous score to the microphone frames it actually analyzed. */
function reduceAnalyzedFrames(
  state: CodevalancheVoiceConversationState,
  event: Extract<CodevalancheVoiceConversationEvent, { kind: "analyzed-frames" }>,
  options: CodevalancheVoiceConversationOptions,
): CodevalancheVoiceConversationStep {
  if (state.phase === "idle" || state.phase === "speaking" || state.cue === "playing" || state.interrupted
    || state.pendingTranscriptions >= CODEVALANCHE_VOICE_MAX_PENDING_TRANSCRIPTIONS) return unchanged(state)
  const utterance = state.utterance
  const enoughSpeech = utterance && (utterance.liveSpeechFrames ?? utterance.speechFrames) * CODEVALANCHE_VOICE_FRAME_MS >= options.minSpeechMs
  const lowScore = event.probability >= 0 && event.probability < .35
  if (enoughSpeech && (!lowScore || state.activity.phase !== "speech")) return unchanged(state)
  const frames = utterance?.frames ?? state.preRoll
  const last = frames.findLastIndex(frame => frame.samples === event.samples.at(-1))
  const first = last + 1 - event.samples.length
  // The transport can finish after a turn closed or a cue played. A score may
  // only credit an intact batch still in this turn, once and in capture order.
  if (event.samples.length < 2 || first < (utterance?.analyzedThroughFrame ?? 0)
    || !event.samples.every((samples, index) => samples === frames[first + index]?.samples)) return unchanged(state)
  if (enoughSpeech && utterance) {
    const silence = state.activity.silenceFramesSinceSpeech
    const after = frames.length - last - 1
    // Silero buffers up to 511 samples. A second consecutive low result certifies
    // the previous batch, while the live detector must cover the latest two frames.
    if (after > silence) return unchanged(state)
    const previous = utterance.quietBatch
    if (previous?.end === first && silence >= after + 2 && frames.length - previous.first > silence) {
      const corrected = frames.length - previous.first
      return { state: { ...state, activity: { ...state.activity, phaseFrames: corrected, silenceFramesSinceSpeech: corrected },
        utterance: { ...utterance, quietBatch: undefined } }, effects: NO_EFFECTS }
    }
    if (silence >= frames.length - first || (previous && previous.end > first)) return unchanged(state)
    return { state: { ...state, utterance: { ...utterance, quietBatch: { first, end: last + 1 } } }, effects: NO_EFFECTS }
  }
  if (lowScore || event.samples.length < CODEVALANCHE_VOICE_SPEECH_ATTACK_FRAMES) return unchanged(state)

  let heard = 0
  let consecutive = 0
  let longest = 0
  let lastHeard = -1
  for (let i = first; i <= last; i++) {
    if (hasCodevalancheVoiceNeuralAttack(frames[i]!.rms, event.probability, utterance?.verifiedOutput ? CODEVALANCHE_VOICE_VERIFIED_ACTIVITY.absoluteFloor : undefined)) {
      heard++
      consecutive++
      longest = Math.max(longest, consecutive)
      lastHeard = i
    } else consecutive = 0
  }
  if (!heard) return unchanged(state)
  if (utterance) {
    const liveSpeechFrames = utterance.liveSpeechFrames ?? utterance.speechFrames
    const analyzedSpeechFrames = (utterance.analyzedSpeechFrames ?? 0) + heard
    const scored = { ...utterance, liveSpeechFrames, analyzedSpeechFrames, analyzedThroughFrame: last + 1,
      speechFrames: Math.max(liveSpeechFrames, analyzedSpeechFrames) }
    return { state: { ...state, utterance: scored }, effects: NO_EFFECTS }
  }
  if (longest < CODEVALANCHE_VOICE_SPEECH_ATTACK_FRAMES) return unchanged(state)
  const quietFrames = frames.length - lastHeard - 1
  const activity: CodevalancheVoiceActivityState = {
    ...state.activity, phase: "speech", hasDetectedSpeech: true, phaseFrames: quietFrames, silenceFramesSinceSpeech: quietFrames,
  }
  const opened = openUtterance({ ...state, activity, loudFrames: quietFrames === 0 ? consecutive : 0 }, frames, heard, state.interrupted)
  const scored = { ...opened.state.utterance!, liveSpeechFrames: 0, analyzedSpeechFrames: heard, analyzedThroughFrame: last + 1 }
  return { state: { ...opened.state, utterance: scored }, effects: opened.effects }
}

/** The live neural probability describes the previous 100 ms batch. At a
 * possible endpoint, give a new microphone onset time to reach that model.
 * Compare with the room immediately before it so a steady fan cannot keep
 * the turn open. This guard never admits a new utterance on energy alone. */
function hasRecentVoiceEnergyRise(frames: readonly CodevalancheVoiceFrame[]): boolean {
  if (frames.length < 18) return false
  const room = frames.slice(-18, -6).map(frame => frame.rms).sort((left, right) => left - right)
  const threshold = Math.max(CODEVALANCHE_VOICE_ABSOLUTE_SPEECH_FLOOR * .2, room[8]! * 2.5)
  if (frames.slice(-6).some(frame => frame.rms >= threshold)) return true
  // With two batches in flight the first new syllable may already be part
  // of the "room" above. Only sustained energy gets this extra window. Once
  // the new level becomes steady the window expires, even for a loud fan.
  if (frames.length < 25) return false
  const prior = frames.slice(-25, -13).map(frame => frame.rms).sort((a, b) => a - b)
  const sustained = Math.max(CODEVALANCHE_VOICE_ABSOLUTE_SPEECH_FLOOR * .2, prior[8]! * 2.5)
  if (frames.slice(-3).every(frame => frame.rms >= sustained)) return true
  // After a pause a strong attack can drop straight into a long soft
  // consonant. By the time the endpoint is due, both room windows above
  // can consist entirely of the new word. Look back at most one second for
  // the change from quiet to that attack. A click has no sustained tail,
  // and a steady fan has no attack distinctly louder than its tail.
  const floor = CODEVALANCHE_VOICE_ABSOLUTE_SPEECH_FLOOR * .25
  const limit = framesForMs(1000)
  let start = frames.length
  while (start && frames.length - start <= limit) {
    const f = frames[start - 1]!
    if (f.rms < floor || f.outputMatch === "echo") break
    start--
  }
  const span = frames.length - start
  if (start < 8 || span < 10 || span > limit) return false
  if (!frames.slice(start - 8, start).every(f => f.rms < floor)) return false
  const tail = Math.max(...frames.slice(start + 4, start + 10).map(f => f.rms))
  const attack = Math.max(CODEVALANCHE_VOICE_ABSOLUTE_SPEECH_FLOOR * 2, tail * 2.2)
  return frames.slice(start, start + 4).filter(f => f.rms >= attack).length >= 2
}

function reduceFrame(
  state: CodevalancheVoiceConversationState,
  frame: CodevalancheVoiceFrame,
  options: CodevalancheVoiceConversationOptions,
): CodevalancheVoiceConversationStep {
  if (state.phase === "idle") return unchanged(state)

  const preRollCapacity = framesForMs(options.preRollMs)

  // The decoder is serial, but capture continues. Stop admitting new audio
  // when the bounded utterance queue is full; the surface announces this.
  if (state.pendingTranscriptions >= CODEVALANCHE_VOICE_MAX_PENDING_TRANSCRIPTIONS) return unchanged(state)

  const step = reduceCodevalancheVoiceActivity(state.activity, frame, state.utterance?.verifiedOutput ? CODEVALANCHE_VOICE_VERIFIED_ACTIVITY : undefined)
  const activity = step.state
  // "Loud" means this exact frame carried sound, not that the gate is open:
  // during the release window the gate is still open on a quiet frame, and
  // counting those would make a cough plus a pause look like a sentence.
  const loud =
    step.event.kind === "speech-started" ||
    (step.event.kind === "speech" && activity.phaseFrames === 0)
  const loudFrames = loud ? state.loudFrames + 1 : 0

  if (state.phase === "speaking") {
    // Barge-in is decided only after `bargeInSpeechMs` of speech, and those
    // words were already said: the pre-roll covers them as well.
    return reduceCodevalancheVoiceSpeakingFrame(state, frame, activity, options, framesForMs(options.preRollMs + options.bargeInSpeechMs))
  }

  // The acknowledgement (or another cue) is sounding: it is the assistant's
  // voice in the room, judged against its own echo like a reply is.
  if (state.cue === "playing" && !state.utterance) {
    return reduceCodevalancheVoiceCueFrame(state, frame, activity, options, openUtterance, framesForMs(options.preRollMs + options.bargeInDuckMs))
  }

  // phase === "listening" (or "thinking"/"transcribing": the microphone stays live)
  if (!state.utterance) {
    // During the brief acoustic tail right after a spoken reply finishes, never
    // open a fresh turn from a frame already classified as speaker echo.
    if (
      state.recentSpoken
      && state.recentSpoken.framesSinceEnd <= framesForMs(CODEVALANCHE_VOICE_POST_SPEECH_TAIL_MS)
      && frame.outputMatch === "echo"
    ) {
      return { state: { ...state, activity, loudFrames: 0 }, effects: NO_EFFECTS }
    }
    const preRoll = pushPreRoll(state.preRoll, frame, preRollCapacity)
    if (step.event.kind === "speech-started" || loud) {
      return openUtterance({ ...state, activity, loudFrames }, preRoll, loudFrames, state.interrupted)
    }
    return { state: { ...state, activity, loudFrames, preRoll }, effects: NO_EFFECTS }
  }

  const frames = [...state.utterance.frames, frame]
  const liveSpeechFrames = (state.utterance.liveSpeechFrames ?? state.utterance.speechFrames) + (loud ? 1 : 0)
  const speechFrames = Math.max(liveSpeechFrames, state.utterance.analyzedSpeechFrames ?? 0)
  const trimTo =
    step.event.kind === "speech-ended"
      ? frames.length
      : loud
        ? null
        : state.utterance.trimTo
  // New speech makes the last partial out of date; the next pause asks again.
  const renewedEnergy = (state.utterance.earlyPause || state.utterance.recheckingEarlyPause) && roseAboveCodevalancheVoiceRoom(state.utterance.frames, frame)
  const utterance: CodevalancheVoiceConversationUtterance = loud || renewedEnergy
    ? { ...state.utterance, frames, liveSpeechFrames, speechFrames, trimTo: null, pauseThroughFrame: undefined, earlyPause: undefined, recheckingEarlyPause: undefined,
      waitForReturnThrough: renewedEnergy && !loud ? frames.length + 6 : undefined,
      policyAfterQuietMs: undefined, partialText: null, partialLanguage: null, partialLanguageConfidence: null }
    : { ...state.utterance, frames, liveSpeechFrames, speechFrames, trimTo }
  const open = { ...state, activity, loudFrames, utterance }

  const tooLong = frames.length * CODEVALANCHE_VOICE_FRAME_MS >= options.maxUtteranceMs
  const unfinished = typeof utterance.partialText === "string"
    && (endsWithoutCodevalancheVoiceClosingMark(utterance.partialText) || isCodevalancheVoiceShortOpeningPartial(utterance.partialText))
  // The first reading was unfinished. Keep its hesitation while the ordinary
  // reading is pending, without assigning its old text to the newer audio.
  const hesitant = (utterance.recheckingEarlyPause && utterance.partialText == null)
    || (unfinished && activity.silenceFramesSinceSpeech * CODEVALANCHE_VOICE_FRAME_MS >= (utterance.policyAfterQuietMs ?? 0))
  const silenceNeededMs = hesitant
    ? Math.max(options.turnEndSilenceMs, options.hesitationTurnEndSilenceMs)
    : options.turnEndSilenceMs
  const turnEnded = hasCodevalancheVoiceTurnEnded(activity, silenceNeededMs)
  const waitingForReturn = frames.length <= (utterance.waitForReturnThrough ?? 0)
  if (turnEnded && !tooLong && (waitingForReturn || (frame.speechProbability != null && hasRecentVoiceEnergyRise(frames)))) {
    return {
      state: { ...open, utterance: { ...utterance, trimTo: null, pauseThroughFrame: undefined, earlyPause: undefined, recheckingEarlyPause: undefined, policyAfterQuietMs: undefined,
        partialText: null, partialLanguage: null, partialLanguageConfidence: null } },
      effects: NO_EFFECTS,
    }
  }
  if (!tooLong && !turnEnded) {
    // A pause long enough to read what was said so far: the partial decides
    // whether this pause may end the turn (a trailing "și" may not).
    const paused = activity.hasDetectedSpeech && activity.silenceFramesSinceSpeech * CODEVALANCHE_VOICE_FRAME_MS >= options.partialPauseMs
    const early = !paused && options.earlyPause === true
    // On the shorter clip Whisper can omit a final stop it recognizes after
    // its normal right context. Only the ordinary clip should add a hesitation.
    const recheck = paused && options.canRecheckPause && utterance.earlyPause && unfinished
      && (utterance.policyAfterQuietMs ?? Infinity) <= options.turnEndSilenceMs
      && (trimTo ?? frames.length) > (utterance.pauseThroughFrame ?? 0)
    if (!waitingForReturn && !options.deferPause && (paused || early) && (utterance.pauseThroughFrame === undefined || recheck) && speechFrames * CODEVALANCHE_VOICE_FRAME_MS >= options.minSpeechMs && utterance.seq !== undefined) {
      // Whisper's punctuation can change with right padding alone. Recreate
      // the ordinary audio boundary independently of the earlier call's runtime.
      const through = recheck
        ? Math.min(trimTo ?? frames.length, frames.length - activity.silenceFramesSinceSpeech + framesForMs(options.partialPauseMs))
        : trimTo
      const partialFrames = through != null ? frames.slice(0, through) : frames
      return {
        state: { ...open, utterance: { ...utterance, pauseThroughFrame: partialFrames.length, earlyPause: early || undefined,
          ...(recheck ? { recheckingEarlyPause: true, partialText: null, partialLanguage: null, partialLanguageConfidence: null, policyAfterQuietMs: undefined } : {}) } },
        effects: [{ kind: "transcribe-partial", seq: utterance.seq, frames: partialFrames, pause: true, ...(early ? { early: true } : {}), ...(recheck ? { recheck: true } : {}) }],
      }
    }
    // Long speech with no pause: a live look at the words so far; the first one after enough speech to tell the language.
    if (loud && utterance.seq !== undefined && speechFrames * CODEVALANCHE_VOICE_FRAME_MS >= (utterance.liveRequestedAt === undefined ? Math.max(options.minSpeechMs, CODEVALANCHE_VOICE_FIRST_LIVE_LOOK_SPEECH_MS) : options.minSpeechMs)
      && (frames.length - (utterance.liveRequestedAt ?? 0)) * CODEVALANCHE_VOICE_FRAME_MS >= options.partialEveryMs) {
      return {
        state: { ...open, utterance: { ...utterance, liveRequestedAt: frames.length } },
        effects: [{ kind: "transcribe-partial", seq: utterance.seq, frames, pause: false }],
      }
    }
    return { state: open, effects: NO_EFFECTS }
  }

  if (speechFrames * CODEVALANCHE_VOICE_FRAME_MS < options.minSpeechMs) {
    // A cough, a chair, a door. Nothing is sent, and if this was mistaken for
    // an interruption the assistant picks its sentence back up.
    return speakPendingCodevalancheVoiceReply(refuseCodevalancheVoiceUtterance(open, "too-short"))
  }

  const cut = trimTo != null ? frames.slice(0, trimTo) : frames
  if (!utterance.verifiedOutput) {
    // Reject flat room/preamp hiss that tripped a brief neural blip without
    // ever rising above the room noise floor — otherwise Whisper invents
    // subtitle lines ("Like, share and subscribe") out of silence.
    let peakRms = 0
    for (const f of cut) {
      if (Number.isFinite(f.rms) && f.rms > peakRms) peakRms = f.rms
    }
    const minPeakRms = Math.max(activity.noiseFloor * 1.6, CODEVALANCHE_VOICE_ABSOLUTE_SPEECH_FLOOR * 0.7)
    if (peakRms < minPeakRms) {
      return speakPendingCodevalancheVoiceReply(refuseCodevalancheVoiceUtterance(open, "too-short"))
    }
  }
  return {
    state: {
      ...open,
      phase: "transcribing",
      pendingTranscriptions: state.pendingTranscriptions + 1,
      utterance: null,
      preRoll: [],
      loudFrames: 0,
      lastRefusal: null,
      // No dead air: something is said the moment the turn ends.
      ...(options.acknowledgeTurns ? { cue: "expected" as const, cueFrames: 0 } : {}),
    },
    effects: [
      { kind: "transcribe", frames: cut, speechMs: speechFrames * CODEVALANCHE_VOICE_FRAME_MS, ...(utterance.echoSource ? { echoSource: utterance.echoSource } : {}),
        // The pause partial still covers everything said (speech clears it); a decode still running for an earlier pause does not.
        ...(utterance.pauseThroughFrame !== undefined && utterance.seq !== undefined
          ? { fromPartial: { seq: utterance.seq, throughFrame: utterance.pauseThroughFrame, text: utterance.partialText || null,
              ...(utterance.partialText && utterance.partialLanguage ? { language: utterance.partialLanguage } : {}),
              ...(utterance.partialText && utterance.partialLanguageConfidence != null ? { confidence: utterance.partialLanguageConfidence } : {}) } }
          : {}) },
      ...(options.acknowledgeTurns ? [{ kind: "acknowledge" as const, runActive: state.runActive || state.awaitingRun }] : []),
    ],
  }
}

/** An utterance opens: numbered, and joined to the turn before it if that turn has not gone out yet. */
export function openUtterance(
  state: CodevalancheVoiceConversationState,
  frames: readonly CodevalancheVoiceFrame[],
  speechFrames: number,
  echoSource: CodevalancheVoiceConversationState["interrupted"],
  verifiedOutput = false,
): CodevalancheVoiceConversationStep {
  const seq = (state.utteranceSeq ?? 0) + 1
  const cue = state.cue ?? "none"
  // Talking again before the acknowledgement sounded, or over it: the words
  // just said have not been sent, so these join them.
  const continuing = cue !== "none" && (state.pendingTranscriptions > 0 || Boolean(state.held))
  return {
    state: {
      ...state,
      phase: "listening",
      preRoll: [],
      utteranceSeq: seq,
      utterance: { frames, speechFrames, trimTo: null, echoSource, seq, ...(verifiedOutput ? { verifiedOutput: true } : {}) },
      lastRefusal: null,
      cue: "none",
      cueFrames: 0,
      joining: state.joining || continuing,
    },
    effects: cue !== "none" ? [{ kind: "stop-cue" }] : NO_EFFECTS,
  }
}
