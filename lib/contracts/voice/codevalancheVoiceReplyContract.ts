/**
 * The shapes voice mode shares about a spoken reply: which run an answer came
 * from, and where playback of it stopped. Types only, so the voice mode
 * contract, the composer draft and the run start can all name them.
 */

/** Only ordinary desktop answer parts carry this provenance. Status, approval
 * and error messages stay outside the interruption policy. */
export type VoiceAnswerOrigin = {
  readonly runId: string
  readonly beforeSteer?: string
  readonly takenSteerIds?: readonly string[]
}

/** Only numeric playback coordinates, never the text or a run identifier. */
export type VoicePlaybackPlace = { readonly part: number; readonly words: number }
