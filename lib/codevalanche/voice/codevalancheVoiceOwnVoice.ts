/**
 * Voice mode: listen to the person, not to the room.
 *
 * THE DEFECT (owner, 11 Nov 2026: "if there is music in the background, the
 * voices in the music should be ignored; if other people are talking in the
 * background, they should not get mixed in"). The loop heard a room. A
 * television, a song with words, a colleague at the next desk are speech to
 * the detector and words to the engine, so what they said went to the agent as
 * the person's own message, and their talking stopped the reply being read.
 *
 * THE RULE. The native side turns the last seconds of the microphone into a
 * speaker embedding (`codevalanche-voice`, `speaker.rs`): 512 numbers that stay
 * close for one voice and far apart for two, in any language. At every pause,
 * what was just said is compared with the person's voice:
 *
 *   - clearly the same voice: the turn goes on as before;
 *   - clearly another voice: the utterance is dropped when it ends. Nothing is
 *     transcribed, nothing is acknowledged, nothing is sent; a reply it had
 *     interrupted is picked up where it stopped;
 *   - anything in between, too little speech to tell, or no answer in time:
 *     the turn goes on as before. Not sure is never a reason to ignore someone.
 *
 * WHOSE VOICE IS "THE PERSON'S" (second review, 11 Nov 2026). The first version
 * took the first second and a half heard after the start as the person, and a
 * television can speak first. Now:
 *
 *   - the first clean sentence is only a candidate, and while there is only a
 *     candidate nobody is left out;
 *   - a second clean sentence that agrees with it confirms it: another
 *     utterance, not a later look at the same one, which holds the same audio
 *     and would agree with itself. Only a confirmed voice makes another voice
 *     "another";
 *   - a clean sentence in a voice unlike the learned one and clearly nearer the
 *     microphone (twice as loud) is not a background voice: it is heard, and
 *     it takes the learned one's place as the candidate. So a television that
 *     spoke first, even twice, gives way when the person at the microphone
 *     speaks. Loudness only ever keeps someone from being ignored; it never
 *     gets anyone ignored;
 *   - "That was my voice", pressed on the notice of a voice that was left out,
 *     is the person's own word: that very voice becomes theirs, confirmed, and
 *     the sentence that was left out is heard after all.
 *
 * THE NOTICE DOES NOT OUTSTAY ITS USE (owner, 11 Nov 2026: "that message must
 * not stay there for ever and ever; if the person presses nothing and goes on
 * and says other things, it goes"). The line "That was another voice in the
 * room" goes when the next utterance opens, as every refusal's notice does,
 * and by itself fifteen seconds after the voice was left out, in a room where
 * nobody says anything more.
 *
 * UNLESS NOTHING GETS THROUGH (Maintainer, 23 Dec 2026: they spoke twice, both were
 * left out, and voice mode looked dead). When two utterances in a row were left
 * out, or one that barely reached the microphone, the line stays while they try
 * again: opening another utterance no longer takes it away. It goes as soon as
 * something they said is heard, or after two minutes.
 *
 * ACCEPTING A TURN IS NOT LEARNING FROM IT. A turn is the person's from a
 * similarity of 0.45. The voice is learned a little better only from a clean
 * sentence of two seconds at 0.60 or more, and never from an utterance marked
 * unfit for learning (`mayEnrol` false: it began over the assistant's own
 * voice, or it continues another utterance): not to create the voice, and not
 * to adjust it either. One utterance teaches once, however often it is looked
 * at.
 *
 * ANOTHER VOICE DOES NOT HOLD UP OURS. When the verdict "another voice" comes
 * while that utterance is in the way of something (a reply it interrupted, a
 * reply waiting to be read, words of the person waiting to be sent), it is
 * dropped at once, not when it ends: a television does not pause.
 *
 * THE PERSON CAN ALWAYS TAKE THE CONVERSATION BACK BY VOICE (second review).
 * The first version, once another voice had been heard, let no voice at all
 * stop a reply until it ended. For fifteen seconds after another voice, talking
 * over a reply is now checked instead of trusted, and never ignored:
 *
 *   - what is said over the reply is kept from its first syllable; when it is
 *     clearly nearer the microphone than that other voice was, the reply is
 *     lowered at once, as always;
 *   - after one second of it, the native side is asked whose voice it is.
 *     Another voice: the reply goes on (and the next second is asked about, for
 *     as long as the talking lasts). The person, a doubt, or no answer: the
 *     reply stops and those words open the person's turn;
 *   - a word too short to tell ("stop") stops the reply, as it always did.
 *
 * WHAT IT DOES NOT DO. It does not separate two voices that talk at once: an
 * utterance in which the person speaks over the television is theirs. It keeps
 * nothing: the voice is learned again each time voice mode starts and never
 * leaves memory.
 *
 * WHAT THE NUMBERS STAND ON, AND WHAT THEY DO NOT. Cosine similarity measured
 * 11 Nov 2026 on eight SYNTHETIC voices (the app's two, two Windows voices and
 * pitch-shifted copies), 2.5 to 4 s sentences: the same voice 0.53 to 0.95, in
 * another language 0.53 and up; another voice 0.13 typically, 0.57 at the very
 * most (the same recording played 12% faster). On one second of speech: the
 * same voice 0.29 and up, another 0.51 at most. These place the bars; they do
 * not prove them for people, microphones and rooms. Every comparison's numbers
 * go to main.log (`codevalancheVoiceModeOwnVoice.ts`), with how often the
 * person had to say "that was my voice", and the bars are to be set again on
 * real conversations before this is on for everyone.
 */

import { CODEVALANCHE_VOICE_FRAME_MS, type CodevalancheVoiceFrame } from "./codevalancheVoiceAudioFrames.ts"
import {
  openUtterance,
  reduceCodevalancheVoiceConversation,
  refuseCodevalancheVoiceUtterance,
  speakPendingCodevalancheVoiceReply,
  type CodevalancheVoiceConversationEffect,
  type CodevalancheVoiceConversationEvent,
  type CodevalancheVoiceConversationOptions,
  type CodevalancheVoiceConversationState,
  type CodevalancheVoiceConversationStep,
} from "./codevalancheVoiceConversation.ts"
import { interruptCodevalancheVoiceReply } from "./codevalancheVoiceConversationEcho.ts"

export type CodevalancheOwnVoiceVerdict = "own" | "other" | "unsure"

/** Speech a sentence needs to be a candidate for, or to confirm, the person's voice. */
export const CODEVALANCHE_OWN_VOICE_ENROL_SPEECH_MS = 1_500
/** Speech needed for the ordinary comparison; less is judged only at the strict bar. */
export const CODEVALANCHE_OWN_VOICE_JUDGE_SPEECH_MS = 1_000
export const CODEVALANCHE_OWN_VOICE_SHORT_SPEECH_MS = 700
export const CODEVALANCHE_OWN_VOICE_SAME = 0.45
export const CODEVALANCHE_OWN_VOICE_OTHER = 0.25
export const CODEVALANCHE_OWN_VOICE_OTHER_SHORT = 0.12
/** A second clean sentence this close to the candidate confirms it. */
export const CODEVALANCHE_OWN_VOICE_CONFIRM = 0.5
/** Learning from a turn asks more than accepting it: this close, and this much speech. */
export const CODEVALANCHE_OWN_VOICE_LEARN = 0.6
export const CODEVALANCHE_OWN_VOICE_LEARN_SPEECH_MS = 2_000
/** A voice this many times louder at the microphone than the learned one is nearer it: not a background voice. */
export const CODEVALANCHE_OWN_VOICE_NEARER = 2
/** Once this many sentences shaped the profile, a new one moves it by a twelfth at most. */
const PROFILE_WEIGHT_CAP = 12

/** The person's voice as learned so far: the sum of their sentences' unit embeddings. */
export type CodevalancheOwnVoiceProfile = {
  readonly sum: readonly number[]
  readonly sentences: number
  /** Two clean sentences agreed, or the person said "that was my voice". Only then is another voice left out. */
  readonly confirmed: boolean
  /** How loud the speech it was learned from was at the microphone (0 to 1), when the listener says. */
  readonly level?: number | null
  /** The utterance it was last learned from: a later look at the same one is the same audio, not a second sentence. */
  readonly from?: number | null
}
export type CodevalancheVoiceprint = { readonly embedding: readonly number[]; readonly speechMs: number; readonly level?: number | null }

function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0, aa = 0, bb = 0
  for (let i = 0; i < a.length; i++) { const x = a[i] ?? 0, y = b[i] ?? 0; dot += x * y; aa += x * x; bb += y * y }
  return aa > 0 && bb > 0 ? dot / Math.sqrt(aa * bb) : 0
}

function loudness(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null
}

function learned(profile: CodevalancheOwnVoiceProfile, print: CodevalancheVoiceprint, from: number | null): CodevalancheOwnVoiceProfile {
  // The mean of what was heard, a long conversation never frozen on its first sentence.
  const keep = Math.min(profile.sentences, PROFILE_WEIGHT_CAP - 1)
  const norm = Math.sqrt(profile.sum.reduce((total, value) => total + value * value, 0)) || 1
  const was = loudness(profile.level), now = loudness(print.level)
  return {
    sum: profile.sum.map((value, index) => value / norm * keep + (print.embedding[index] ?? 0)), sentences: keep + 1, confirmed: true,
    level: was !== null && now !== null ? (was * keep + now) / (keep + 1) : was ?? now, from,
  }
}

/**
 * Whose voice a print is, against the profile, and the profile to keep.
 * `mayEnrol` false: an utterance that cannot be trusted to be the person alone
 * (it began over the assistant's voice, or continues another); it is judged,
 * and teaches nothing. `intentional`: the person just asked to be learned
 * again, so the first clean sentence is theirs at once. `utterance`: which
 * utterance the print is of, when the caller knows.
 */
export function judgeCodevalancheOwnVoice(
  profile: CodevalancheOwnVoiceProfile | null,
  print: CodevalancheVoiceprint | null,
  mayEnrol: boolean,
  intentional = false,
  utterance: number | null = null,
): { readonly verdict: CodevalancheOwnVoiceVerdict; readonly similarity: number | null; readonly profile: CodevalancheOwnVoiceProfile | null } {
  const usable = print && print.embedding.length > 0 && print.embedding.every(Number.isFinite) && Number.isFinite(print.speechMs)
  if (!usable) return { verdict: "unsure", similarity: null, profile }
  const clean = mayEnrol && print.speechMs >= CODEVALANCHE_OWN_VOICE_ENROL_SPEECH_MS
  const level = loudness(print.level)
  const candidate = (): CodevalancheOwnVoiceProfile => ({ sum: [...print.embedding], sentences: 1, confirmed: intentional, level, from: utterance })
  if (!profile || profile.sum.length !== print.embedding.length) {
    return clean ? { verdict: "own", similarity: null, profile: candidate() } : { verdict: "unsure", similarity: null, profile: null }
  }
  const similarity = cosine(profile.sum, print.embedding)
  const was = loudness(profile.level)
  // Another utterance than the one last learned from: only that is a second sentence.
  const second = utterance === null || profile.from == null || utterance !== profile.from
  // Unlike the learned voice and clearly nearer the microphone: heard, and the candidate from here on.
  const takesOver = clean && level !== null && was !== null && level >= was * CODEVALANCHE_OWN_VOICE_NEARER
  if (!profile.confirmed) {
    // Only a candidate so far: nobody is left out, whatever the similarity says.
    if (clean && second && similarity >= CODEVALANCHE_OWN_VOICE_CONFIRM) return { verdict: "own", similarity, profile: learned(profile, print, utterance) }
    if (similarity < CODEVALANCHE_OWN_VOICE_OTHER) return { verdict: "unsure", similarity, profile: takesOver ? candidate() : profile }
    return { verdict: similarity >= CODEVALANCHE_OWN_VOICE_SAME ? "own" : "unsure", similarity, profile }
  }
  if (print.speechMs < CODEVALANCHE_OWN_VOICE_SHORT_SPEECH_MS) return { verdict: "unsure", similarity, profile }
  const short = print.speechMs < CODEVALANCHE_OWN_VOICE_JUDGE_SPEECH_MS
  if (similarity < (short ? CODEVALANCHE_OWN_VOICE_OTHER_SHORT : CODEVALANCHE_OWN_VOICE_OTHER)) {
    return takesOver ? { verdict: "unsure", similarity, profile: candidate() } : { verdict: "other", similarity, profile }
  }
  if (similarity < CODEVALANCHE_OWN_VOICE_SAME) return { verdict: "unsure", similarity, profile }
  const teaches = mayEnrol && second && print.speechMs >= CODEVALANCHE_OWN_VOICE_LEARN_SPEECH_MS && similarity >= CODEVALANCHE_OWN_VOICE_LEARN
  return { verdict: "own", similarity, profile: teaches ? learned(profile, print, utterance) : profile }
}

// --------------------------------------------------------------------------- the turn machine's side

type Speaking = CodevalancheVoiceConversationState["interrupted"]

/** What someone is saying over a reply while another voice is around, kept until it is known whose voice it is. */
type Probe = {
  readonly id: number
  readonly frames: readonly CodevalancheVoiceFrame[]
  readonly speechFrames: number
  readonly quietFrames: number
  /** Frames since the native side was asked whose voice it is; null before. */
  readonly askedFrames: number | null
  readonly levelSum: number
  /** The reply was lowered for it. */
  readonly ducked: boolean
}

/** The utterance last left out as another voice, kept a short while in case the person says it was theirs. */
type LeftOut = {
  readonly frames: readonly CodevalancheVoiceFrame[]
  readonly speechFrames: number
  readonly echoSource: Speaking
  readonly ageFrames: number
}

/** What the turn machine keeps about whose voice it hears (`state.voice`). */
export type CodevalancheVoiceOwnVoiceTurns = {
  /** The newest verdict on the open utterance: which utterance, and how much of its speech it covers. */
  readonly seq: number | null
  readonly verdict: CodevalancheOwnVoiceVerdict | null
  readonly coveredSpeechFrames: number
  /** Frames left of "another voice is talking in this room": talking over a reply is checked before it stops it. */
  readonly otherAroundFrames: number
  /** How loud that other voice was at the microphone (0 when not known). */
  readonly otherLevel: number
  readonly probe: Probe | null
  readonly probes: number
  readonly leftOut: LeftOut | null
  /** Frames the notice about the voice last left out may still stay on screen. */
  readonly noticeFrames: number
  /** Utterances left out since something was last heard. */
  readonly leftOutInARow: number
  /** The voice last checked barely reached the microphone, against how loud the person's own is. */
  readonly faint: boolean
  /** Nothing gets through: the notice stays while they try again. */
  readonly noticeHeld: boolean
  /** The person said to listen to every voice: off until voice mode is started again. */
  readonly off: boolean
}

const NO_VERDICT: CodevalancheVoiceOwnVoiceTurns = {
  seq: null, verdict: null, coveredSpeechFrames: 0, otherAroundFrames: 0, otherLevel: 0, probe: null, probes: 0, leftOut: null, noticeFrames: 0,
  leftOutInARow: 0, faint: false, noticeHeld: false, off: false,
}

export type CodevalancheVoiceOwnVoiceEvent =
  /**
   * The native side said whose voice it is, for the speech heard by then: utterance `seq`, or, with a negative
   * `seq`, the talking over a reply numbered `-seq`. `level`: how loud that speech was (0 to 1), when known.
   * `faint`: far below how loud the person's own voice is at this microphone.
   */
  | { readonly kind: "voice-checked"; readonly seq: number; readonly verdict: CodevalancheOwnVoiceVerdict; readonly coveredSpeechFrames: number; readonly level?: number | null; readonly faint?: boolean }
  /** The person asked to be heard whatever the comparison says. */
  | { readonly kind: "listen-to-all-voices" }
  /** The person said the voice that was left out was theirs. */
  | { readonly kind: "relearn-own-voice" }

export type CodevalancheVoiceOwnVoiceEffect =
  | {
      readonly kind: "check-voice"
      /** The utterance, or (negative) the talking over a reply. */
      readonly seq: number
      /** How far back it reaches, which is the audio to compare. */
      readonly milliseconds: number
      readonly speechFrames: number
      /** Whether this may teach the person's voice. */
      readonly enrol: boolean
    }
  /** The voice last left out is the person's (or, with none, the next clean sentence is). */
  | { readonly kind: "relearn-voice" }

/** How long the room counts as holding another voice after one was heard. */
export const CODEVALANCHE_OWN_VOICE_OTHER_AROUND_MS = 15_000
/** Talking over a reply, with another voice around: asked whose voice it is after this much of it. */
export const CODEVALANCHE_OWN_VOICE_PROBE_CHECK_MS = 1_000
/** No answer this long after asking: the reply stops. The person is never kept waiting on a comparison. */
export const CODEVALANCHE_OWN_VOICE_PROBE_GIVE_UP_MS = 600
/** "That was my voice" also sends the sentence that was left out, when it is no older than this. */
export const CODEVALANCHE_OWN_VOICE_HEAR_AGAIN_MS = 30_000
/** The notice "that was another voice" goes by itself after this long. */
export const CODEVALANCHE_OWN_VOICE_NOTICE_MS = 15_000
/** The same notice while nothing gets through (two left out in a row, or a voice that barely reached the microphone). */
const CODEVALANCHE_OWN_VOICE_HELD_NOTICE_MS = 120_000
/** Below this share of the person's own loudness, a voice barely reached the microphone. */
const CODEVALANCHE_OWN_VOICE_FAINT = 0.25
/** Talking that goes on this soon after an utterance was left out is the same talking. */
const SAME_TALKING_MS = 1_000
/** A verdict older than this much new speech no longer speaks for the utterance. */
const STALE_AFTER_SPEECH_MS = 500
const MAX_CHECK_MS = 10_000

const NO_EFFECTS: readonly CodevalancheVoiceConversationEffect[] = []

function frames(ms: number): number {
  return Math.round(ms / CODEVALANCHE_VOICE_FRAME_MS)
}

function newest<T>(items: readonly T[], most: number): readonly T[] {
  return items.length > most ? items.slice(items.length - most) : items
}

/** One frame of time for what is only kept a while. */
function tick(voice: CodevalancheVoiceOwnVoiceTurns): CodevalancheVoiceOwnVoiceTurns {
  if (voice.otherAroundFrames <= 0 && !voice.leftOut && voice.noticeFrames <= 0) return voice
  const leftOut = voice.leftOut && voice.leftOut.ageFrames < frames(CODEVALANCHE_OWN_VOICE_HEAR_AGAIN_MS) ? { ...voice.leftOut, ageFrames: voice.leftOut.ageFrames + 1 } : null
  return { ...voice, otherAroundFrames: Math.max(0, voice.otherAroundFrames - 1), leftOut, noticeFrames: Math.max(0, voice.noticeFrames - 1) }
}

/** The notice about a voice left out has been up long enough: with this frame it goes by itself. */
function noticeOver(voice: CodevalancheVoiceOwnVoiceTurns, state: CodevalancheVoiceConversationState): CodevalancheVoiceConversationState {
  return voice.noticeFrames === 1 && state.lastRefusal === "other-voice" ? { ...state, lastRefusal: null } : state
}

/** Whether a voice barely reached the microphone, against the voice learned. */
export function isCodevalancheOwnVoiceFaint(profile: CodevalancheOwnVoiceProfile | null, level: number | null | undefined): boolean {
  const was = loudness(profile?.level), now = loudness(level)
  return was !== null && now !== null && now < was * CODEVALANCHE_OWN_VOICE_FAINT
}

/** Refusals the screen keeps to itself: they do not take the place of a notice that is held. */
const SAYS_NOTHING: ReadonlySet<CodevalancheVoiceConversationState["lastRefusal"]> = new Set([null, "too-short", "empty-transcript", "lone-fragment"])

/** While nothing gets through, another try (or a cough) does not take the notice away. */
function holdNotice(state: CodevalancheVoiceConversationState): CodevalancheVoiceConversationState {
  return state.phase !== "idle" && state.voice?.noticeHeld && state.voice.noticeFrames > 0 && SAYS_NOTHING.has(state.lastRefusal)
    ? { ...state, lastRefusal: "other-voice" } : state
}

/** Words of theirs were heard: the count starts again, and a held notice has nothing more to say. */
function heardAgain(state: CodevalancheVoiceConversationState): CodevalancheVoiceConversationState {
  const voice = state.voice
  if (!voice || (voice.leftOutInARow === 0 && !voice.noticeHeld)) return state
  return { ...state, voice: { ...voice, leftOutInARow: 0, noticeHeld: false, noticeFrames: voice.noticeHeld ? 0 : voice.noticeFrames } }
}

/** The detector is told someone is talking now: it measured these frames against the reply, not the room. */
function talking(activity: CodevalancheVoiceConversationState["activity"]): CodevalancheVoiceConversationState["activity"] {
  return { ...activity, phase: "speech", phaseFrames: 0, hasDetectedSpeech: true, silenceFramesSinceSpeech: 0 }
}

/** The open utterance is another voice: it ends here, unheard, and what it held up goes on. */
function dropOtherVoice(state: CodevalancheVoiceConversationState, voice: CodevalancheVoiceOwnVoiceTurns): CodevalancheVoiceConversationStep {
  const utterance = state.utterance
  const before = voice.leftOut
  // Kept a short while: "that was my voice" hears it after all. Talking that went straight on is one sentence.
  const joined = utterance && before && before.ageFrames - utterance.frames.length <= frames(SAME_TALKING_MS) ? before : null
  const leftOut: LeftOut | null = utterance ? {
    frames: newest(joined ? [...joined.frames, ...utterance.frames] : utterance.frames, frames(CODEVALANCHE_OWN_VOICE_HEAR_AGAIN_MS)),
    speechFrames: (joined?.speechFrames ?? 0) + utterance.speechFrames,
    echoSource: joined ? joined.echoSource : utterance.echoSource ?? null,
    ageFrames: 0,
  } : before
  const step = speakPendingCodevalancheVoiceReply(refuseCodevalancheVoiceUtterance(state, "other-voice"))
  // Talking that went straight on is still the same sentence, not a second try.
  const leftOutInARow = joined ? Math.max(1, voice.leftOutInARow) : voice.leftOutInARow + 1
  const noticeHeld = voice.noticeHeld || voice.faint || leftOutInARow >= 2
  return {
    state: { ...step.state, voice: { ...voice, seq: null, verdict: null, coveredSpeechFrames: 0, leftOut, leftOutInARow, noticeHeld,
      noticeFrames: frames(noticeHeld ? CODEVALANCHE_OWN_VOICE_HELD_NOTICE_MS : CODEVALANCHE_OWN_VOICE_NOTICE_MS) } },
    effects: step.effects,
  }
}

/** The talking over the reply may be the person: the reply stops, and what they said opens their turn. */
function takeTheTurn(state: CodevalancheVoiceConversationState, voice: CodevalancheVoiceOwnVoiceTurns, probe: Probe): CodevalancheVoiceConversationStep {
  const level = probe.speechFrames > 0 ? probe.levelSum / probe.speechFrames : 0
  const step = interruptCodevalancheVoiceReply({ ...state, activity: talking(state.activity) }, probe.frames, probe.speechFrames, { level, echoLevel: state.echoLevel, threshold: 0 })
  return { state: { ...step.state, voice: { ...voice, probe: null } }, effects: step.effects }
}

/**
 * One frame while a reply is read and another voice is around. The plain
 * machine measures the frame against the reply's echo as always, but is not
 * allowed to stop the reply by itself: what is said over it is kept and
 * checked first (the header's steps).
 */
function speakingUnderAnotherVoice(
  state: CodevalancheVoiceConversationState,
  frame: CodevalancheVoiceFrame,
  options: CodevalancheVoiceConversationOptions,
  voice: CodevalancheVoiceOwnVoiceTurns,
): CodevalancheVoiceConversationStep {
  const step = reduceCodevalancheVoiceConversation(state, { kind: "frame", frame }, { ...options, bargeIn: false })
  const now = noticeOver(voice, step.state)
  const ticked = tick(voice)
  // Above the reply's own echo, as the plain machine counts it: this frame, and the run it belongs to.
  const over = now.loudFrames > state.loudFrames
  const level = Number.isFinite(frame.rms) ? Math.max(0, frame.rms) : 0
  const onset = frames(options.bargeInDuckMs)

  let heard: Probe
  if (voice.probe) {
    const probe = voice.probe
    heard = {
      ...probe,
      frames: newest([...probe.frames, frame], frames(MAX_CHECK_MS)),
      speechFrames: probe.speechFrames + (over ? 1 : 0),
      quietFrames: now.loudFrames === 0 ? probe.quietFrames + 1 : 0,
      askedFrames: probe.askedFrames === null ? null : probe.askedFrames + 1,
      levelSum: probe.levelSum + (over ? level : 0),
    }
  } else {
    if (now.loudFrames < onset) return { state: { ...now, voice: ticked }, effects: step.effects }
    // Someone starts: their first syllable is in the pre-roll. Talking that simply goes on after an answer starts a new second.
    const starts = now.loudFrames === onset
    const first = starts ? now.preRoll : [frame]
    const speechFrames = starts ? Math.min(now.loudFrames, first.length) : over ? 1 : 0
    heard = {
      id: ticked.probes + 1, frames: first, speechFrames, quietFrames: 0, askedFrames: null, ducked: false,
      levelSum: first.slice(first.length - speechFrames).reduce((total, each) => total + (Number.isFinite(each.rms) ? Math.max(0, each.rms) : 0), 0),
    }
  }
  const counted: CodevalancheVoiceOwnVoiceTurns = { ...ticked, probes: Math.max(ticked.probes, heard.id) }
  const speechMs = heard.speechFrames * CODEVALANCHE_VOICE_FRAME_MS
  const stopped = heard.quietFrames >= frames(options.bargeInRecoverMs)

  if (heard.askedFrames !== null && heard.askedFrames >= frames(CODEVALANCHE_OWN_VOICE_PROBE_GIVE_UP_MS)) {
    // No answer: the person is not kept waiting on a comparison.
    return takeTheTurn({ ...now, voice: counted }, counted, heard)
  }
  if (heard.askedFrames === null && stopped && speechMs < options.bargeInSpeechMs) {
    // A cough, a chair: nothing to ask about, and the reply comes back up if it was lowered.
    return {
      state: { ...now, voice: { ...counted, probe: null }, ...(heard.ducked ? { ducked: false, duckQuietFrames: 0 } : {}) },
      effects: heard.ducked ? [...step.effects, { kind: "restore-playback" }] : step.effects,
    }
  }
  const effects: CodevalancheVoiceConversationEffect[] = [...step.effects]
  // Clearly nearer the microphone than the other voice was (or nothing known about it): lowered at once, as always.
  const nearer = heard.speechFrames >= onset && (counted.otherLevel <= 0 || heard.levelSum / heard.speechFrames >= counted.otherLevel * CODEVALANCHE_OWN_VOICE_NEARER)
  if (!heard.ducked && nearer) { heard = { ...heard, ducked: true }; effects.push({ kind: "duck-playback" }) }
  // Whose voice is it: after a second of it, or when it ended sooner (a short word is asked about with what there is).
  if (heard.askedFrames === null && (stopped || speechMs >= CODEVALANCHE_OWN_VOICE_PROBE_CHECK_MS)) {
    heard = { ...heard, askedFrames: 0 }
    effects.push({
      kind: "check-voice", seq: -heard.id, speechFrames: heard.speechFrames,
      milliseconds: Math.min(MAX_CHECK_MS, heard.frames.length * CODEVALANCHE_VOICE_FRAME_MS), enrol: false,
    })
  }
  return { state: { ...now, voice: { ...counted, probe: heard }, ...(heard.ducked ? { ducked: true, duckQuietFrames: 0 } : {}) }, effects }
}

/** The reply ended, or was replaced, while someone was talking over it: their words are not lost. */
function settleProbe(
  before: CodevalancheVoiceConversationState,
  step: CodevalancheVoiceConversationStep,
  voice: CodevalancheVoiceOwnVoiceTurns,
  options: CodevalancheVoiceConversationOptions,
): CodevalancheVoiceConversationStep {
  const probe = voice.probe
  const now = step.state
  if (!probe || now.phase === "speaking") return step
  if (now.phase === "idle") return now.voice?.probe ? { state: { ...now, voice: { ...now.voice, probe: null } }, effects: step.effects } : step
  const effects: readonly CodevalancheVoiceConversationEffect[] = probe.ducked ? [...step.effects, { kind: "restore-playback" }] : step.effects
  const settled: CodevalancheVoiceConversationState = { ...now, voice: { ...(now.voice ?? voice), probe: null }, ducked: false, duckQuietFrames: 0 }
  if (now.utterance || probe.speechFrames * CODEVALANCHE_VOICE_FRAME_MS < options.bargeInSpeechMs) return { state: settled, effects }
  const opened = openUtterance({ ...settled, activity: talking(now.activity) }, probe.frames, probe.speechFrames, before.speaking)
  return { state: opened.state, effects: [...effects, ...opened.effects] }
}

/** "That was my voice": their voice is learned from it, and the sentence that was left out is heard after all. */
function relearn(state: CodevalancheVoiceConversationState, voice: CodevalancheVoiceOwnVoiceTurns): CodevalancheVoiceConversationStep {
  // A held notice stays up while the next words are being said: pressed then, those words go on and are judged as theirs.
  const leftOut = state.lastRefusal === "other-voice" && !state.utterance ? voice.leftOut : null
  const effects: CodevalancheVoiceConversationEffect[] = [...(voice.probe?.ducked ? [{ kind: "restore-playback" as const }] : []), { kind: "relearn-voice" }]
  // Until their voice is confirmed again nobody is left out and nothing stands between a voice and a reply.
  const fresh: CodevalancheVoiceConversationState = {
    ...state, voice: { ...NO_VERDICT, probes: voice.probes }, lastRefusal: state.lastRefusal === "other-voice" ? null : state.lastRefusal,
    ...(voice.probe?.ducked ? { ducked: false, duckQuietFrames: 0 } : {}),
  }
  if (!leftOut) return { state: fresh, effects }
  // The sentence is whole: the very next frame ends its turn, and it is transcribed and sent like any other.
  const said = { ...state.activity, phase: "silence" as const, phaseFrames: 0, hasDetectedSpeech: true, silenceFramesSinceSpeech: frames(60_000) }
  const step = state.phase === "speaking" && state.speaking
    // It had been said over this reply: now it does stop it.
    ? interruptCodevalancheVoiceReply({ ...fresh, activity: said }, leftOut.frames, leftOut.speechFrames, { level: 0, echoLevel: state.echoLevel, threshold: 0 })
    : openUtterance({ ...fresh, activity: said }, leftOut.frames, leftOut.speechFrames, leftOut.echoSource)
  return { state: step.state, effects: [...effects, ...step.effects] }
}

/**
 * `reduceCodevalancheVoiceConversation` with the rule above around it. `on`
 * false is the plain machine.
 */
export function reduceCodevalancheVoiceOwnVoiceTurns(
  state: CodevalancheVoiceConversationState,
  event: CodevalancheVoiceConversationEvent,
  options: CodevalancheVoiceConversationOptions,
  on = true,
): CodevalancheVoiceConversationStep {
  const voice = state.voice ?? NO_VERDICT
  if (event.kind === "listen-to-all-voices" || event.kind === "relearn-own-voice") {
    if (!on || state.phase === "idle" || voice.off) return { state, effects: NO_EFFECTS }
    if (event.kind === "relearn-own-voice") return relearn(state, voice)
    return {
      state: {
        ...state, voice: { ...NO_VERDICT, off: true }, lastRefusal: state.lastRefusal === "other-voice" ? null : state.lastRefusal,
        ...(voice.probe?.ducked ? { ducked: false, duckQuietFrames: 0 } : {}),
      },
      effects: voice.probe?.ducked ? [{ kind: "restore-playback" }] : NO_EFFECTS,
    }
  }
  if (!on || voice.off) return reduceCodevalancheVoiceConversation(state, event, options)

  if (event.kind === "voice-checked") {
    if (state.phase === "idle") return { state, effects: NO_EFFECTS }
    const other = event.verdict === "other"
    const around = other ? frames(CODEVALANCHE_OWN_VOICE_OTHER_AROUND_MS) : voice.otherAroundFrames
    const otherLevel = other ? loudness(event.level) ?? voice.otherLevel : voice.otherLevel
    if (event.seq < 0) {
      // About the talking over a reply.
      const probe = voice.probe
      if (!probe || probe.id !== -event.seq || state.phase !== "speaking") return { state, effects: NO_EFFECTS }
      if (!other) return takeTheTurn(state, voice, probe)
      return {
        state: { ...state, voice: { ...voice, probe: null, otherAroundFrames: around, otherLevel }, ...(probe.ducked ? { ducked: false, duckQuietFrames: 0 } : {}) },
        effects: probe.ducked ? [{ kind: "restore-playback" }] : NO_EFFECTS,
      }
    }
    const utterance = state.utterance
    if (!utterance || utterance.seq !== event.seq) return { state, effects: NO_EFFECTS }
    const heard: CodevalancheVoiceOwnVoiceTurns = {
      ...voice, seq: event.seq, verdict: event.verdict, coveredSpeechFrames: event.coveredSpeechFrames, otherAroundFrames: around, otherLevel, faint: event.faint === true,
    }
    const inTheWay = Boolean(state.interrupted || state.joining || state.held || state.pendingReplies.length > 0)
    const current = utterance.speechFrames - event.coveredSpeechFrames < frames(STALE_AFTER_SPEECH_MS)
    if (other && inTheWay && current) return dropOtherVoice(state, heard)
    return { state: { ...state, voice: heard }, effects: NO_EFFECTS }
  }

  // With another voice around, talking over a reply is checked before it stops it (and is never just ignored).
  if (event.kind === "frame" && state.phase === "speaking" && state.speaking && options.bargeIn && (voice.otherAroundFrames > 0 || voice.probe)) {
    return speakingUnderAnotherVoice(state, event.frame, options, voice)
  }
  const step = settleProbe(state, reduceCodevalancheVoiceConversation(state, event, options), voice, options)
  if (event.kind !== "frame") {
    // The plain machine leaves no refusal behind only when the words were accepted.
    const accepted = event.kind === "transcribed" && step.state !== state && step.state.lastRefusal === null
    const next = accepted ? heardAgain(step.state) : holdNotice(step.state)
    return next === step.state ? step : { state: next, effects: step.effects }
  }

  const utterance = state.utterance
  const ended = step.effects.some(effect => effect.kind === "transcribe")
  if (ended && utterance && voice.seq === utterance.seq && voice.verdict === "other"
    && utterance.speechFrames - voice.coveredSpeechFrames < frames(STALE_AFTER_SPEECH_MS)) {
    // The turn the plain machine just ended is not the person's: undone, and refused in its place.
    return dropOtherVoice(state, voice)
  }
  const after = step.state.voice ?? voice
  const ticked = tick(after)
  const kept = holdNotice(ticked === after ? step.state : { ...noticeOver(after, step.state), voice: ticked })
  // Clean finalized utterances that never fired a mid-speech partial still need
  // an enrolment check so the owner's voice profile can confirm on two clean sentences.
  // Skip synthetic replays from `relearn` (which already updated the profile and start at 60 s silence).
  if (
    ended
    && utterance
    && utterance.seq !== undefined
    && voice.seq !== utterance.seq
    && !utterance.echoSource
    && !state.joining
    && state.activity.silenceFramesSinceSpeech < frames(30_000)
    && utterance.speechFrames * CODEVALANCHE_VOICE_FRAME_MS >= CODEVALANCHE_OWN_VOICE_ENROL_SPEECH_MS
  ) {
    return {
      state: kept,
      effects: [...step.effects, {
        kind: "check-voice", seq: utterance.seq, speechFrames: utterance.speechFrames,
        milliseconds: Math.min(MAX_CHECK_MS, utterance.frames.length * CODEVALANCHE_VOICE_FRAME_MS),
        enrol: true,
      }],
    }
  }
  // Wherever the plain machine looks at the words so far (a pause, or a second of unbroken speech), ask whose voice it is.
  const look = step.effects.find(effect => effect.kind === "transcribe-partial")
  const open = step.state.utterance
  if (!look || !open || open.seq === undefined) return kept === step.state ? step : { state: kept, effects: step.effects }
  return {
    state: kept,
    effects: [...step.effects, {
      kind: "check-voice", seq: open.seq, speechFrames: open.speechFrames,
      milliseconds: Math.min(MAX_CHECK_MS, open.frames.length * CODEVALANCHE_VOICE_FRAME_MS),
      enrol: !open.echoSource && !step.state.joining,
    }],
  }
}
