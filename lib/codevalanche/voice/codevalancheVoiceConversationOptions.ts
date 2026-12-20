/** Shared by the settings reader and the turn reducer. No audio runtime dependencies. */
export type CodevalancheVoiceConversationOptions = {
  /**
   * Silence that ends a turn. THE setting of voice mode: too low and the
   * machine interrupts anyone who thinks mid-sentence, too high and it feels
   * deaf. 700 ms, judged on the neural speech probability when the frame
   * carries one (stage 2, 22 Oct 2026; it was 900 ms on loudness).
   */
  readonly turnEndSilenceMs: number
  /**
   * The longer wait when the latest partial transcript carries no closing
   * mark: the person is still choosing words, in whatever language. See
   * `codevalancheVoiceTurnEnd.ts`.
   */
  readonly hesitationTurnEndSilenceMs: number
  /** A pause this long inside an utterance asks for a partial transcript. */
  readonly partialPauseMs: number
  /** A warm idle decoder can read this particular pause after two matching quiet batches. */
  readonly earlyPause?: boolean
  /** A live preview is still being decoded. Leave this pause available for the next frame. */
  readonly deferPause?: boolean
  /** A warm idle decoder can check an unfinished early hypothesis on the ordinary pause audio. */
  readonly canRecheckPause?: boolean
  /**
   * Speech this long without such a pause asks for a live one too (stage 3):
   * the words so far, for the surface to show. Never decides the turn.
   */
  readonly partialEveryMs: number
  /** Sound shorter than this is a cough, a door, a chair — never a turn. */
  readonly minSpeechMs: number
  /** A turn that never pauses is cut here so the engine is not fed forever. */
  readonly maxUtteranceMs: number
  /** Whether talking over the assistant stops it. */
  readonly bargeIn: boolean
  /**
   * Sustained speech required to interrupt the assistant. Higher than the
   * detector's own attack window on purpose: a cough during a reply must not
   * cut it off, because recovering costs the user a whole re-listen. Before
   * that, `bargeInDuckMs` of it already lowers the assistant's voice, and
   * `bargeInRecoverMs` of quiet afterwards brings it back where it was.
   */
  readonly bargeInSpeechMs: number
  readonly bargeInDuckMs: number
  readonly bargeInRecoverMs: number
  /**
   * The echo-learning window after a short cue (the acknowledgement) starts.
   * Shorter than `echoGuardMs`: the cue is already synthesized, so it sounds
   * the moment it is played, and a guard as long as the cue would leave a
   * person who keeps talking over it unheard.
   */
  readonly cueGuardMs: number
  /**
   * How long a turn's words wait under a sounding acknowledgement for the
   * person to go on. Past it, with nobody talking, they are sent while the
   * acknowledgement finishes: waiting for its last syllable cost ~1.4 s per
   * turn in the stage 2 replay, and a continuation after this point still
   * reaches the agent, as words spoken while it works.
   */
  readonly cueHoldMs: number
  /**
   * The surface plays an acknowledgement when a turn ends and reports it with
   * `cue-started` / `cue-ended`. Off, a turn's transcript is sent the moment
   * it arrives, as before stage 2; voice mode turns it on.
   */
  readonly acknowledgeTurns: boolean
  /**
   * Audio kept before the gate opens. The detector needs ~60 ms of sound to be
   * sure, and those 60 ms are the first consonant. Without this buffer the
   * transcript reads "ood morning".
   */
  readonly preRollMs: number
  /**
   * How far above the assistant's OWN measured level a frame must be to count
   * as the user talking over it. See `reduceCodevalancheVoiceSpeakingFrame` (codevalancheVoiceConversationEcho.ts).
   *
   * 3 is the smallest ratio that survived the real defect: the assistant's
   * playback leaks into the microphone at a level that is itself well above the
   * absolute speech floor, so any threshold derived from the quiet room is
   * crossed by the reply's first syllable.
   */
  readonly bargeInMarginRatio: number
  /**
   * A window after `speak` starts during which barge-in CANNOT fire and the
   * echo estimate is learned instead.
   *
   * It has to cover the speech engine's start latency — Windows SAPI through
   * WebView2 takes 150-400 ms before a sound exists — plus enough syllables to
   * measure. Without it the estimate is still zero when the first loud frame
   * arrives, and zero times any ratio is the absolute floor again.
   */
  readonly echoGuardMs: number
}

export const CODEVALANCHE_VOICE_FIRST_LIVE_LOOK_SPEECH_MS = 2_000 // on ~1 s Whisper read Romanian as Arabic script, with or without the language given
export const CODEVALANCHE_VOICE_CONVERSATION_DEFAULT_OPTIONS: CodevalancheVoiceConversationOptions = {
  turnEndSilenceMs: 700,
  hesitationTurnEndSilenceMs: 1_200,
  partialPauseMs: 300,
  partialEveryMs: 2_000,
  minSpeechMs: 300,
  maxUtteranceMs: 30_000,
  bargeIn: true,
  bargeInSpeechMs: 350,
  bargeInDuckMs: 150,
  bargeInRecoverMs: 200,
  cueGuardMs: 100,
  cueHoldMs: 400,
  acknowledgeTurns: false,
  preRollMs: 200,
  bargeInMarginRatio: 3,
  echoGuardMs: 700,
}

/** Bounds the pause the user may configure, in the settings and here. */
export const CODEVALANCHE_VOICE_TURN_END_SILENCE_MIN_MS = 400
export const CODEVALANCHE_VOICE_TURN_END_SILENCE_MAX_MS = 3_000

/** Clamp a user-chosen pause into the range the loop behaves well in. */
export function clampCodevalancheVoiceTurnEndSilenceMs(value: number): number {
  if (!Number.isFinite(value)) return CODEVALANCHE_VOICE_CONVERSATION_DEFAULT_OPTIONS.turnEndSilenceMs
  return Math.min(
    CODEVALANCHE_VOICE_TURN_END_SILENCE_MAX_MS,
    Math.max(CODEVALANCHE_VOICE_TURN_END_SILENCE_MIN_MS, Math.round(value)),
  )
}
