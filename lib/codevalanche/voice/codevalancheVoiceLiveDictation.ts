/**
 * Live dictation: the words appear in the composer while the user is still
 * speaking, provisional at first and settled once a pause closes the phrase
 * (owner, 11 Oct 2026 — "exactly like Claude desktop", on every surface and in
 * every language).
 *
 * ONE WINDOW OF UNSETTLED AUDIO. Everything said since the last settled phrase
 * is the window. While the user speaks, the window is transcribed again and
 * again (the INTERIM, shown muted); when the user pauses, the window up to the
 * pause is transcribed once more and its text is SETTLED. The window then
 * starts at the pause. There is never more than one request in flight: the
 * local engine decodes one clip at a time, so a second request would only
 * queue behind the first and arrive stale.
 *
 * NO TIMERS. Every decision is taken when a 20 ms frame arrives or a request
 * completes (the studio's poll-interval law forbids timers under five seconds,
 * and a frame clock is the honest one anyway: it measures audio, not waiting).
 *
 * WHY THE THRESHOLDS ARE WHAT THEY ARE (measured on the reference system, see
 * `codevalancheVoiceLiveTranscribeRequest.ts`). The full encoder is right
 * every time; a shortened encoder is three times faster but, on
 * large-v3-turbo, sometimes drops the first words of a phrase or says it
 * twice — failures no text check can see. So a SETTLED phrase is always
 * decoded the way the batch recorder decodes (full encoder, whisper's own
 * fallback), and the shortened encoder only ever draws the muted preview,
 * behind the guard below. HOW LONG a phrase must be before a pause settles it,
 * when previews start and whether they may take the shortened encoder follow
 * the engine's MEASURED full-decode time (`codevalancheVoiceLivePace.ts`): on
 * the CPU (~4.5 s a decode) that is 3.5 s of speech and the shortened encoder,
 * exactly as before; on a GPU (~0.18 s) a second, and the full encoder.
 * Shorter phrases wait for the next one, or for a longer pause, or for Stop.
 *
 * EVERY CLIP THE ENGINE SEES IS SPEECH. A settled phrase goes through the same
 * silence trim the batch recorder always used; whisper does not answer a quiet
 * room with nothing, it answers with invented sentences.
 */

import {
  CODEVALANCHE_VOICE_ACTIVITY_INITIAL_STATE,
  CODEVALANCHE_VOICE_SPEECH_ATTACK_FRAMES,
  CODEVALANCHE_VOICE_SPEECH_RELEASE_FRAMES,
  reduceCodevalancheVoiceActivity,
  selectCodevalancheVoiceSpeechFrames,
  type CodevalancheVoiceActivityState,
} from "./codevalancheVoiceActivityDetection.ts"
import {
  CODEVALANCHE_VOICE_FRAME_MS,
  CODEVALANCHE_VOICE_FRAME_SAMPLES,
  CODEVALANCHE_VOICE_TARGET_SAMPLE_RATE,
  countCodevalancheVoiceFrameSamples,
  encodeCodevalancheVoiceWav,
  measureCodevalancheVoiceDurationMs,
  type CodevalancheVoiceFrame,
} from "./codevalancheVoiceAudioFrames.ts"
import {
  CODEVALANCHE_VOICE_LIVE_CONTEXT_PROMPT_MAX_CHARS,
  resolveCodevalancheVoiceLiveAudioCtx,
} from "./codevalancheVoiceLiveTranscribeRequest.ts"
import {
  codevalancheLiveDictationPagePace,
  recordCodevalancheLiveDictationDecode,
  resolveCodevalancheLiveDictationLengths,
  type CodevalancheLiveDictationPace,
} from "./codevalancheVoiceLivePace.ts"

/** Which language every request decodes in, and who decides it. */
export type CodevalancheLiveDictationLanguage =
  /** Settings > Voice names the language: sent on every request. */
  | { readonly mode: "explicit"; readonly tag: string }
  /**
   * The local engine, Settings says "detect". The session decodes in ONE
   * language and asks the engine which language it hears only until it has
   * enough evidence (see `weighCodevalancheLiveDictationLanguage`): one short
   * window never moves it. `remembered` is the language a previous session
   * CONFIRMED; the session starts in it, interim words included.
   */
  | { readonly mode: "detect"; readonly remembered: string | null }
  /** A hosted service, Settings says "detect": it detects on absence. */
  | { readonly mode: "engine" }

export type CodevalancheLiveDictationPolicy = {
  /** Interim words. The local engine only: a hosted route bills per request. */
  readonly interim: boolean
  /** A clip-sized encoder on clips long enough to trust it. Local only. */
  readonly reducedContext: boolean
  readonly language: CodevalancheLiveDictationLanguage
}

export type CodevalancheLiveDictationRequest = {
  readonly purpose: "interim" | "final"
  readonly wav: Uint8Array
  readonly durationMs: number
  readonly sampleRate: number
  readonly reducedContext: boolean
  readonly detectLanguage: boolean
  /** A re-decode of a guarded result, with whisper's own fallback on. */
  readonly fullQuality: boolean
  /** The language to decode in; `null` lets the engine detect. */
  readonly languageTag: string | null
  /** The end of what was already settled, so the next phrase continues it. */
  readonly contextPrompt: string | null
  readonly signal: AbortSignal
}

export type CodevalancheLiveDictationReply = {
  readonly text: string
  readonly detectedLanguage: string | null
  readonly detectedLanguageConfidence?: number | null
}

export type CodevalancheLiveDictationView = {
  /** Settled text, one entry per settled phrase, in order. */
  readonly committed: readonly string[]
  /** Provisional text after it: what the current phrase sounds like so far. */
  readonly provisional: readonly string[]
}

export type CodevalancheLiveDictationOutcome =
  | { readonly kind: "appended" }
  | { readonly kind: "no-speech" }
  | { readonly kind: "failed"; readonly message: string; readonly wroteAny: boolean }
  | { readonly kind: "discarded" }

export type CodevalancheLiveDictationSession = {
  /** One captured frame, in capture order. */
  pushFrame(frame: CodevalancheVoiceFrame): void
  /**
   * Stop: settles everything still unsettled. `allFrames` is what the capture
   * returned — the frames already pushed plus any tail flushed at stop.
   */
  finish(allFrames: readonly CodevalancheVoiceFrame[]): Promise<CodevalancheLiveDictationOutcome>
  /** ×: nothing more is written, the request in flight is abandoned. */
  discard(): void
  /**
   * The user edited the dictated words by hand. Everything shown is theirs
   * now, so the audio behind the provisional words is not settled a second
   * time over their edit. Returns the (empty) view to render.
   */
  settleShown(): CodevalancheLiveDictationView
  view(): CodevalancheLiveDictationView
}

const FRAME_MS = CODEVALANCHE_VOICE_FRAME_MS
const msToFrames = (ms: number) => Math.ceil(ms / FRAME_MS)

/** Audio kept before a detected onset, so the first syllable is never clipped. */
const PRE_ROLL_FRAMES = msToFrames(300) + CODEVALANCHE_VOICE_SPEECH_ATTACK_FRAMES
/** A pause this long settles even a short phrase. */
export const CODEVALANCHE_LIVE_DICTATION_LONG_PAUSE_MS = 1_200
/** A window this long is cut at its quietest moment even mid-sentence. */
export const CODEVALANCHE_LIVE_DICTATION_WINDOW_MAX_MS = 20_000
/** Where the forced cut looks for its quiet moment: the last 2.5 s. */
const CUT_SEARCH_FRAMES = msToFrames(2_500)
const CUT_QUIET_FRAMES = msToFrames(100)
/** Silence-only audio is re-checked offline this often, then dropped. */
const SILENT_WINDOW_CHECK_FRAMES = msToFrames(10_000)
/** Interim refresh: at least a second of new audio, more on a slow engine. */
export const CODEVALANCHE_LIVE_DICTATION_INTERIM_MIN_GAP_MS = 1_000
const INTERIM_LATENCY_FACTOR = 1.5
/** Interim answers slower than this (smoothed) turn interim off: phrases only. */
export const CODEVALANCHE_LIVE_DICTATION_INTERIM_SLOW_MS = 3_000
/** After a failed phrase, wait for this much more audio before asking again. */
const FINAL_RETRY_FRAMES = msToFrames(3_000)
/**
 * The engine's pace, measured before the first words need it. Until a full
 * decode has answered, every length is the CPU's (3.5 s of speech before the
 * first preview), so on a GPU that answers in ~0.2 s the FIRST dictation after
 * the app starts showed nothing for its first 3.5 s. One short clip, sent as
 * the first frame arrives, measures the engine while the person is still
 * drawing breath; its words are never shown. Local engine only.
 */
const PACE_PROBE_FRAMES = msToFrames(1_000)

// ---------------------------------------------------------------------------
// WHICH LANGUAGE, ON WHAT EVIDENCE (owner, 12 Oct 2026). A 34 s Romanian
// dictation came back Romanian for its first phrase and Portuguese for the
// rest: the session asked the engine for the language ONCE, on one phrase of a
// second or two, believed the answer ("pt" -- whisper confuses the Romance
// languages on short audio), decoded everything after it under the Portuguese
// token, and remembered "pt" for the next session too. The rules now:
//
//  - the session decodes in the language it STARTED in (the remembered one,
//    or the one the engine names for the first phrase when nothing is
//    remembered) until evidence says otherwise;
//  - a phrase with less than 1.5 s of speech is never asked for its language
//    and never counts: on short audio the answer is a guess;
//  - moving to another language takes TWO consecutive counted phrases naming
//    that same language, together at least 6 s of speech. A phrase naming the
//    session's own language breaks the run. The phrases decoded in the old
//    language while the evidence built up are decoded again in the new one;
//  - a remembered language is confirmed by 3 s of speech the engine agrees
//    with; a language this session found itself, by the same bar a move needs;
//  - only a CONFIRMED language is reported to be remembered;
//  - once confirmed, or after six detections without a verdict, the session
//    stops asking: detection costs a second encoder pass on every request
//    (`codevalancheVoiceLiveTranscribeRequest.ts`), ~4.5 s on the CPU, so it is
//    paid while it decides something and never after.
// Settings > Voice naming a language bypasses all of it: that language, always.
// ---------------------------------------------------------------------------

/** Below this much speech a phrase is not asked its language and is no evidence. */
export const CODEVALANCHE_LIVE_DICTATION_LANGUAGE_WINDOW_MIN_MS = 1_500
/** Consecutive counted phrases naming one other language before the session moves to it. */
export const CODEVALANCHE_LIVE_DICTATION_LANGUAGE_SWITCH_WINDOWS = 2
/** ...and the speech those phrases must hold together. */
export const CODEVALANCHE_LIVE_DICTATION_LANGUAGE_SWITCH_MS = 6_000
/** Agreeing speech that confirms a remembered language for this session. */
export const CODEVALANCHE_LIVE_DICTATION_LANGUAGE_CONFIRM_MS = 3_000
/** Detections one session may ask for; after them it keeps the language it has. */
export const CODEVALANCHE_LIVE_DICTATION_LANGUAGE_MAX_DETECTIONS = 6
/** Phrases kept to decode again if the session moves to another language. */
const LANGUAGE_REDECODE_MAX_PHRASES = 6

type LanguageEvidence = { readonly windows: number; readonly speechMs: number }

/** What a "detect" session knows about the language it is hearing. */
export type CodevalancheLiveDictationLanguageState = {
  /** The language every request decodes in; `null` until the engine first names one. */
  readonly tag: string | null
  /** `remembered`: a previous session confirmed it. `detected`: this session's own finding. */
  readonly origin: "remembered" | "detected" | "none"
  /** Enough evidence for `tag`: it is remembered, and nothing more is asked. */
  readonly confirmed: boolean
  /** Counted phrases that named `tag`. */
  readonly support: LanguageEvidence
  /** Consecutive counted phrases that named one other language. */
  readonly challenger: (LanguageEvidence & { readonly tag: string }) | null
  /** Detections asked for so far. */
  readonly detections: number
}

export type CodevalancheLiveDictationLanguageVerdict = {
  readonly state: CodevalancheLiveDictationLanguageState
  /** `confirmed`: `tag` reached its bar. `switched`: the session moved to `tag`. */
  readonly event: "none" | "confirmed" | "switched"
}

const NO_EVIDENCE: LanguageEvidence = { windows: 0, speechMs: 0 }

export function initialCodevalancheLiveDictationLanguage(remembered: string | null): CodevalancheLiveDictationLanguageState {
  const tag = readCodevalancheLiveDictationSubtag(remembered)
  return { tag, origin: tag ? "remembered" : "none", confirmed: false, support: NO_EVIDENCE, challenger: null, detections: 0 }
}

/** Whether a phrase of this much speech may be asked its language at all. */
export function countsAsCodevalancheLiveDictationLanguageEvidence(speechMs: number): boolean {
  return Number.isFinite(speechMs) && speechMs >= CODEVALANCHE_LIVE_DICTATION_LANGUAGE_WINDOW_MIN_MS
}

function meetsStrongBar(evidence: LanguageEvidence): boolean {
  return evidence.windows >= CODEVALANCHE_LIVE_DICTATION_LANGUAGE_SWITCH_WINDOWS
    && evidence.speechMs >= CODEVALANCHE_LIVE_DICTATION_LANGUAGE_SWITCH_MS
}

/**
 * One detection, weighed. `detected` is what the engine named for a phrase of
 * `speechMs` of speech. Pure, so the rules above are tested without audio.
 */
export function weighCodevalancheLiveDictationLanguage(
  state: CodevalancheLiveDictationLanguageState,
  observation: { readonly detected: string | null; readonly speechMs: number },
): CodevalancheLiveDictationLanguageVerdict {
  const detections = state.detections + 1
  const detected = readCodevalancheLiveDictationSubtag(observation.detected)
  const counts = countsAsCodevalancheLiveDictationLanguageEvidence(observation.speechMs)
  if (!detected) return { state: { ...state, detections }, event: "none" }
  if (state.tag === null) {
    // Nothing remembered: the first language the engine names is where the
    // session starts (that phrase was decoded in it), not yet what it is.
    const support = counts ? { windows: 1, speechMs: observation.speechMs } : NO_EVIDENCE
    return { state: { tag: detected, origin: "detected", confirmed: false, support, challenger: null, detections }, event: "none" }
  }
  if (!counts) return { state: { ...state, detections }, event: "none" }
  if (detected === state.tag) {
    const support = { windows: state.support.windows + 1, speechMs: state.support.speechMs + observation.speechMs }
    const confirmed = state.origin === "remembered"
      ? support.speechMs >= CODEVALANCHE_LIVE_DICTATION_LANGUAGE_CONFIRM_MS
      : meetsStrongBar(support)
    return { state: { ...state, support, challenger: null, confirmed, detections }, event: confirmed ? "confirmed" : "none" }
  }
  const challenger = state.challenger?.tag === detected
    ? { tag: detected, windows: state.challenger.windows + 1, speechMs: state.challenger.speechMs + observation.speechMs }
    : { tag: detected, windows: 1, speechMs: observation.speechMs }
  if (meetsStrongBar(challenger)) {
    const support = { windows: challenger.windows, speechMs: challenger.speechMs }
    return { state: { tag: detected, origin: "detected", confirmed: true, support, challenger: null, detections }, event: "switched" }
  }
  return { state: { ...state, challenger, detections }, event: "none" }
}

export function createCodevalancheLiveDictationSession(options: {
  readonly policy: CodevalancheLiveDictationPolicy
  readonly transcribe: (request: CodevalancheLiveDictationRequest) => Promise<CodevalancheLiveDictationReply>
  readonly onChange?: (view: CodevalancheLiveDictationView) => void
  /** Format settled words for the draft after the decoder and its context are finished with them. */
  readonly writeSettledText?: (text: string) => string
  /** A language this session CONFIRMED (never a single guess): the next session starts in it. */
  readonly onLanguageConfirmed?: (tag: string) => void
  /** Injected in tests; the wall clock only measures how long answers take. */
  readonly now?: () => number
  /** How fast the engine answered before; the page's own pace when omitted. */
  readonly pace?: CodevalancheLiveDictationPace
  /** Measure an unmeasured local engine with one short clip as the first frame arrives (`PACE_PROBE_FRAMES`). */
  readonly probePace?: boolean
}): CodevalancheLiveDictationSession {
  const { policy } = options
  const now = options.now ?? (() => Date.now())
  const pace = options.pace ?? codevalancheLiveDictationPagePace
  // Previews and the clip-sized encoder are granted to the engine on this
  // computer only (the cost law in useCodevalancheComposerVoiceDictation.ts):
  // a hosted route bills per request, so its lengths stay the fixed ones.
  const local = policy.interim || policy.reducedContext
  const lengths = () => resolveCodevalancheLiveDictationLengths(local ? pace.fullDecodeMs : null)
  const frames: CodevalancheVoiceFrame[] = []
  let vad: CodevalancheVoiceActivityState = CODEVALANCHE_VOICE_ACTIVITY_INITIAL_STATE

  // The unsettled window: [windowStart, frames.length).
  let windowStart = 0
  let windowHasSpeech = false
  /** First onset in the window, with its pre-roll. Interim clips start here. */
  let speechStart: number | null = null
  /** End of the release after the latest speech, while the speaker is quiet. */
  let pauseAt: number | null = null
  /**
   * The latest pause the speaker has already talked past, and how long it was.
   * A settled phrase takes ~4.5 s on the CPU; a pause that came and went
   * meanwhile still closes the phrase before it once the engine is free.
   */
  let closedPause: { at: number; quietMs: number } | null = null

  const committed: string[] = []
  let provisional: { start: number; upTo: number; text: string } | null = null
  let wroteAny = false

  let inFlight: { purpose: "interim" | "final"; controller: AbortController } | null = null
  /** Bumped by `settleShown`: answers to requests sent before it are dropped. */
  let epoch = 0
  /**
   * What was on screen at the first edit of an epoch: the frame its preview
   * reached, or -1 with no preview. A phrase in flight across that edit had
   * audio the person never saw; that audio is heard again (Sol audit R1).
   */
  let shownAtEdit: { epoch: number; upTo: number } | null = null
  let lastInterimUpTo = 0
  let interimLatencyMs: number | null = null
  let interimSamples = 0
  let interimDisabled = !policy.interim
  let interimFailures = 0
  let finalBlockedUntil = 0
  let failure: string | null = null

  /** The "detect" session's language and the evidence behind it. */
  let language = initialCodevalancheLiveDictationLanguage(policy.language.mode === "detect" ? policy.language.remembered : null)
  /**
   * Settled phrases decoded while the language was still unconfirmed, with
   * their audio: decoded again if the session moves to another language.
   * Only phrases of the current `epoch` (an edit by hand makes them the user's).
   */
  let unconfirmedPhrases: Array<{ index: number; epoch: number; decodedIn: string | null; wav: Uint8Array; durationMs: number }> = []

  let finishing = false
  let discarded = false
  const drained: Array<() => void> = []

  const view = (): CodevalancheLiveDictationView => ({
    committed: options.writeSettledText ? committed.map(options.writeSettledText) : committed.slice(),
    provisional: provisional && provisional.text ? [provisional.text] : [],
  })
  const emit = () => {
    if (!discarded) options.onChange?.(view())
  }

  /** Whether this "detect" session still asks the engine which language it hears. */
  function stillWeighingLanguage(): boolean {
    return policy.language.mode === "detect" && !language.confirmed
      && language.detections < CODEVALANCHE_LIVE_DICTATION_LANGUAGE_MAX_DETECTIONS
  }

  /** The language a settled phrase of `speechMs` decodes in, and whether it is asked to detect. */
  function requestLanguage(speechMs: number): { tag: string | null; detect: boolean } {
    const mode = policy.language
    if (mode.mode === "explicit") return { tag: mode.tag, detect: false }
    if (mode.mode === "engine") return { tag: null, detect: false }
    // A null tag still decodes in the language Whisper hears. On Stop, a
    // first vote cannot confirm a language or guide another phrase, so skip
    // the extra encoder pass that reports the language back to us.
    if (language.tag === null) return { tag: null, detect: !finishing }
    return { tag: language.tag, detect: stillWeighingLanguage() && countsAsCodevalancheLiveDictationLanguageEvidence(speechMs) }
  }

  /** Interim words need a language to decode in without paying for detection. */
  function interimLanguage(): string | null {
    const mode = policy.language
    if (mode.mode === "explicit") return mode.tag
    if (mode.mode === "engine") return null
    return language.tag
  }

  /**
   * The session moved to `tag`: the phrases decoded in the old language while
   * the evidence built up are decoded again in the new one, each replacing its
   * own words. One request at a time, like everything else; a phrase that
   * fails keeps the words it had.
   */
  async function decodeUnconfirmedAgain(tag: string): Promise<void> {
    const phrases = unconfirmedPhrases
    unconfirmedPhrases = []
    for (const phrase of phrases) {
      if (phrase.epoch !== epoch || phrase.decodedIn === tag) continue
      const answer = await ask("final", {
        wav: phrase.wav,
        durationMs: phrase.durationMs,
        // The words around it may be in the old language: no context.
        contextPrompt: null,
        reducedContext: false,
        fullQuality: true,
        detectLanguage: false,
        languageTag: tag,
      })
      if (discarded) return
      if (!answer.ok || phrase.epoch !== epoch) continue
      const text = normalizeCodevalancheLiveDictationText(answer.reply.text)
      if (text && phrase.index < committed.length) committed[phrase.index] = text
    }
  }

  function contextTail(): string | null {
    const text = committed.join(" ").trim()
    if (!text) return null
    return text.length > CODEVALANCHE_VOICE_LIVE_CONTEXT_PROMPT_MAX_CHARS
      ? text.slice(text.length - CODEVALANCHE_VOICE_LIVE_CONTEXT_PROMPT_MAX_CHARS)
      : text
  }

  /** Starts a new window at `cut`, still mid-speech when the cut was forced. */
  function restartWindowAt(cut: number) {
    windowStart = cut
    const speaking = vad.phase === "speech" && cut >= frames.length - 1
    const forcedMidSpeech = vad.phase === "speech" && pauseAt === null
    windowHasSpeech = speaking || forcedMidSpeech
    speechStart = windowHasSpeech ? cut : null
    pauseAt = null
    if (closedPause && closedPause.at <= cut) closedPause = null
    lastInterimUpTo = cut
  }

  function quietestCut(end: number): number {
    const from = Math.max(windowStart + 1, end - CUT_SEARCH_FRAMES)
    let best = end
    let bestLevel = Number.POSITIVE_INFINITY
    for (let at = from; at + CUT_QUIET_FRAMES <= end; at += 1) {
      let level = 0
      for (let index = at; index < at + CUT_QUIET_FRAMES; index += 1) level += frames[index]?.rms ?? 0
      if (level < bestLevel) {
        bestLevel = level
        best = at + Math.floor(CUT_QUIET_FRAMES / 2)
      }
    }
    return best
  }

  /** Where the next settled phrase ends, or `null` when none is due. */
  function dueFinalCut(end: number): number | null {
    if (end <= windowStart) return null
    if (finishing) return end
    if (end < finalBlockedUntil) return null
    if (!windowHasSpeech) {
      // The live detector can miss words spoken while it calibrated; the
      // offline trim seeds itself from the whole clip and does not. Silence it
      // confirms is dropped, never sent.
      if (end - windowStart < SILENT_WINDOW_CHECK_FRAMES) return null
      if (selectCodevalancheVoiceSpeechFrames(frames.slice(windowStart, end)).hasSpeech) return end
      windowStart = Math.max(windowStart, end - PRE_ROLL_FRAMES)
      return null
    }
    const onset = speechStart ?? windowStart
    const { phraseMinMs } = lengths()
    if (pauseAt !== null) {
      const spokenMs = (pauseAt - onset) * FRAME_MS
      const quietMs = (end - pauseAt + CODEVALANCHE_VOICE_SPEECH_RELEASE_FRAMES) * FRAME_MS
      if (spokenMs >= phraseMinMs) return pauseAt
      if (quietMs >= CODEVALANCHE_LIVE_DICTATION_LONG_PAUSE_MS) return pauseAt
      return null
    }
    if (closedPause && closedPause.at > windowStart) {
      const spokenMs = (closedPause.at - onset) * FRAME_MS
      if (spokenMs >= phraseMinMs) return closedPause.at
      if (closedPause.quietMs >= CODEVALANCHE_LIVE_DICTATION_LONG_PAUSE_MS) return closedPause.at
    }
    if ((end - windowStart) * FRAME_MS >= CODEVALANCHE_LIVE_DICTATION_WINDOW_MAX_MS) return quietestCut(end)
    return null
  }

  function pump() {
    if (discarded || inFlight) return
    const end = frames.length
    const cut = dueFinalCut(end)
    if (cut !== null) {
      void settle(cut)
      return
    }
    if (finishing) {
      for (const resolve of drained.splice(0)) resolve()
      return
    }
    maybeSendInterim(end)
  }

  async function ask(purpose: "interim" | "final", request: Omit<CodevalancheLiveDictationRequest, "purpose" | "signal" | "sampleRate">) {
    const controller = new AbortController()
    inFlight = { purpose, controller }
    const startedAt = now()
    try {
      const reply = await options.transcribe({
        ...request,
        purpose,
        sampleRate: CODEVALANCHE_VOICE_TARGET_SAMPLE_RATE,
        signal: controller.signal,
      })
      const elapsedMs = now() - startedAt
      // A full-encoder answer is the engine's pace; a clip-sized one is not.
      const fullEncoder = request.fullQuality || !request.reducedContext
        || resolveCodevalancheVoiceLiveAudioCtx(request.durationMs) === null
      if (local && fullEncoder) recordCodevalancheLiveDictationDecode(pace, elapsedMs)
      return { ok: true as const, reply, elapsedMs }
    } catch (error) {
      return {
        ok: false as const,
        message: error instanceof Error && error.message ? error.message : "Could not transcribe that recording.",
        aborted: controller.signal.aborted,
        elapsedMs: now() - startedAt,
      }
    } finally {
      if (inFlight?.controller === controller) inFlight = null
    }
  }

  function maybeSendInterim(end: number) {
    if (interimDisabled || !windowHasSpeech || speechStart === null) return
    const tag = interimLanguage()
    if (policy.language.mode !== "explicit" && tag === null) return
    const from = Math.max(windowStart, speechStart)
    if ((end - from) * FRAME_MS < lengths().interimStartMs) return
    // A quiet speaker adds nothing new to show.
    if (pauseAt !== null && lastInterimUpTo >= pauseAt) return
    const gapMs = Math.max(CODEVALANCHE_LIVE_DICTATION_INTERIM_MIN_GAP_MS, INTERIM_LATENCY_FACTOR * (interimLatencyMs ?? 0))
    if ((end - Math.max(lastInterimUpTo, from)) * FRAME_MS < gapMs) return
    void sendInterim(from, end, tag)
  }

  async function sendInterim(from: number, end: number, tag: string | null) {
    lastInterimUpTo = end
    const clip = frames.slice(from, end)
    const durationMs = measureCodevalancheVoiceDurationMs(countCodevalancheVoiceFrameSamples(clip))
    const sentEpoch = epoch
    const answer = await ask("interim", {
      wav: encodeCodevalancheVoiceWav(clip, CODEVALANCHE_VOICE_TARGET_SAMPLE_RATE),
      durationMs,
      reducedContext: policy.reducedContext && lengths().reducedContext,
      detectLanguage: false,
      fullQuality: false,
      languageTag: tag,
      contextPrompt: contextTail(),
    })
    if (discarded) return
    if (!answer.ok) {
      // An interim is a preview; losing one costs nothing but the preview.
      if (!answer.aborted && ++interimFailures >= 2) interimDisabled = true
      pump()
      return
    }
    interimFailures = 0
    interimLatencyMs = interimLatencyMs === null ? answer.elapsedMs : interimLatencyMs * 0.6 + answer.elapsedMs * 0.4
    interimSamples += 1
    // A machine that cannot keep up gets settled phrases only, not a preview
    // that lags further behind the speaker with every refresh.
    if (interimSamples >= 2 && interimLatencyMs > CODEVALANCHE_LIVE_DICTATION_INTERIM_SLOW_MS) interimDisabled = true
    if (sentEpoch === epoch && !finishing && from >= windowStart) {
      const text = normalizeCodevalancheLiveDictationText(answer.reply.text)
      const previous = provisional && provisional.start === from ? provisional.text : null
      if (text && assessCodevalancheLiveDictationText(text, durationMs, previous) === "ok") {
        provisional = { start: from, upTo: end, text }
        emit()
      }
    }
    pump()
  }

  function hearUnseenAgain(start: number, cut: number, onset: number | null, sentEpoch: number) {
    const shown = shownAtEdit?.epoch === sentEpoch ? shownAtEdit.upTo : -1
    const from = Math.max(start, shown)
    // Only one request is ever out, so nothing after `cut` has been settled.
    if (from >= cut || windowStart > cut) return
    windowStart = from
    windowHasSpeech = true
    speechStart = Math.min(Math.max(onset ?? from, from), speechStart ?? Number.POSITIVE_INFINITY)
    lastInterimUpTo = from
    if (pauseAt === null && vad.phase !== "speech") pauseAt = frames.length
  }

  async function settle(cut: number) {
    const start = windowStart
    const onset = speechStart
    restartWindowAt(cut)
    const { frames: speech, hasSpeech } = selectCodevalancheVoiceSpeechFrames(frames.slice(start, cut))
    if (!hasSpeech) {
      if (provisional && provisional.upTo <= cut) {
        provisional = null
        emit()
      }
      pump()
      return
    }
    const durationMs = measureCodevalancheVoiceDurationMs(countCodevalancheVoiceFrameSamples(speech))
    const wav = encodeCodevalancheVoiceWav(speech, CODEVALANCHE_VOICE_TARGET_SAMPLE_RATE)
    const requested = requestLanguage(durationMs)
    const sentEpoch = epoch
    const sentWhileFinishing = finishing
    // A settled phrase is what the user sends: decoded exactly as the batch
    // recorder decodes, full encoder and whisper's own fallback. On the bench
    // a shortened encoder dropped a phrase's first words or repeated it, and
    // nothing in the text says so (see the header).
    const base = { wav, durationMs, contextPrompt: contextTail(), reducedContext: false, fullQuality: true }
    let answer = await ask("final", {
      ...base,
      detectLanguage: requested.detect,
      languageTag: requested.tag,
    })
    if (discarded) return
    /** The language this phrase's words are in: the one asked for, or, asked for none, the one heard. */
    let decodedIn = requested.tag
    let switchedTo: string | null = null
    if (answer.ok && requested.detect) {
      const detected = readCodevalancheLiveDictationSubtag(answer.reply.detectedLanguage)
      if (requested.tag === null) decodedIn = detected
      const verdict = weighCodevalancheLiveDictationLanguage(language, { detected, speechMs: durationMs })
      language = verdict.state
      if (verdict.event === "confirmed") {
        unconfirmedPhrases = []
        if (language.tag) options.onLanguageConfirmed?.(language.tag)
      } else if (verdict.event === "switched" && language.tag) {
        switchedTo = language.tag
        options.onLanguageConfirmed?.(language.tag)
        // This phrase was decoded in the old language: again, in the new one.
        if (decodedIn !== language.tag) {
          const again = await ask("final", { ...base, contextPrompt: null, detectLanguage: false, languageTag: language.tag })
          if (discarded) return
          if (again.ok) {
            answer = again
            decodedIn = language.tag
          }
        }
      }
    }
    if (sentEpoch !== epoch) {
      // The person edited while this phrase was out: what they saw is theirs,
      // the audio they never saw is asked for again at the next pause or Stop.
      hearUnseenAgain(start, cut, onset, sentEpoch)
      pump()
      return
    }
    if (!answer.ok) {
      failure = answer.message
      // The words are not lost while the microphone is still open: the window
      // goes back to where it was and the next pause, or Stop, asks again.
      if (!(sentWhileFinishing && finishing) && windowStart === cut) {
        windowStart = start
        windowHasSpeech = true
        speechStart = Math.min(onset ?? start, speechStart ?? Number.POSITIVE_INFINITY)
        finalBlockedUntil = frames.length + FINAL_RETRY_FRAMES
      }
      pump()
      return
    }
    failure = null
    if (sentEpoch === epoch) {
      const text = normalizeCodevalancheLiveDictationText(answer.reply.text)
      if (text) {
        committed.push(text)
        wroteAny = true
        // While the language is still being weighed, the phrase keeps its
        // audio in case the session moves (bounded: the newest few).
        if (stillWeighingLanguage()) {
          unconfirmedPhrases.push({ index: committed.length - 1, epoch, decodedIn, wav, durationMs })
          if (unconfirmedPhrases.length > LANGUAGE_REDECODE_MAX_PHRASES) unconfirmedPhrases.shift()
        }
      }
      if (switchedTo) {
        await decodeUnconfirmedAgain(switchedTo)
        if (discarded) return
      } else if (!stillWeighingLanguage()) {
        unconfirmedPhrases = []
      }
      if (provisional) {
        const remainder = provisional.upTo > cut ? dropSettledWords(provisional.text, text) : ""
        provisional = remainder ? { start: cut, upTo: provisional.upTo, text: remainder } : null
      }
      emit()
    }
    pump()
  }

  /** A clip of the quiet before speech, decoded once to learn the engine's pace (never shown). */
  async function probePace() {
    const quiet: CodevalancheVoiceFrame[] = Array.from({ length: PACE_PROBE_FRAMES }, () => ({ samples: new Int16Array(CODEVALANCHE_VOICE_FRAME_SAMPLES), rms: 0, peak: 0 }))
    await ask("interim", {
      wav: encodeCodevalancheVoiceWav(quiet, CODEVALANCHE_VOICE_TARGET_SAMPLE_RATE),
      durationMs: PACE_PROBE_FRAMES * FRAME_MS,
      // The full encoder, so the answer is the pace a settled phrase pays.
      reducedContext: false,
      detectLanguage: false,
      fullQuality: false,
      languageTag: interimLanguage(),
      contextPrompt: null,
    })
    pump()
  }

  return {
    pushFrame(frame) {
      if (finishing || discarded) return
      frames.push(frame)
      if (frames.length === 1 && options.probePace && local && policy.interim && pace.fullDecodeMs === null && !inFlight) void probePace()
      const index = frames.length - 1
      const step = reduceCodevalancheVoiceActivity(vad, frame)
      vad = step.state
      if (step.event.kind === "speech-started") {
        windowHasSpeech = true
        if (pauseAt !== null) {
          closedPause = { at: pauseAt, quietMs: (index - pauseAt + CODEVALANCHE_VOICE_SPEECH_RELEASE_FRAMES) * FRAME_MS }
        }
        pauseAt = null
        if (speechStart === null) speechStart = Math.max(windowStart, index - PRE_ROLL_FRAMES)
      } else if (step.event.kind === "speech-ended") {
        pauseAt = index + 1
      }
      pump()
    },
    async finish(allFrames) {
      if (discarded) return { kind: "discarded" }
      for (let index = frames.length; index < allFrames.length; index += 1) frames.push(allFrames[index]!)
      finishing = true
      // A preview nobody will see is not worth waiting for.
      if (inFlight?.purpose === "interim") inFlight.controller.abort()
      await new Promise<void>((resolve) => {
        drained.push(resolve)
        pump()
      })
      if (discarded) return { kind: "discarded" }
      // Stop settles everything: muted words are replaced by settled ones and
      // are never left behind in the draft.
      if (provisional) {
        provisional = null
        emit()
      }
      if (failure !== null) return { kind: "failed", message: failure, wroteAny }
      return wroteAny ? { kind: "appended" } : { kind: "no-speech" }
    },
    discard() {
      if (discarded) return
      discarded = true
      unconfirmedPhrases = []
      inFlight?.controller.abort()
      for (const resolve of drained.splice(0)) resolve()
    },
    settleShown() {
      if (shownAtEdit?.epoch !== epoch) shownAtEdit = { epoch, upTo: provisional?.upTo ?? -1 }
      if (committed.length > 0 || provisional) wroteAny = true
      committed.length = 0
      // The user's words now: never decoded again into another language.
      unconfirmedPhrases = []
      if (provisional) {
        windowStart = Math.max(windowStart, provisional.upTo)
        lastInterimUpTo = windowStart
        if (vad.phase !== "speech") {
          windowHasSpeech = false
          speechStart = null
          pauseAt = null
        } else {
          speechStart = windowStart
        }
        provisional = null
      }
      epoch += 1
      return view()
    },
    view,
  }
}

/**
 * Line breaks and runs of spaces, as the batch recorder always flattened them.
 * whisper wraps its lines before punctuation too ("for the owner\n. Keep"):
 * such a break joins tight, so the draft never reads "owner . Keep".
 */
export function normalizeCodevalancheLiveDictationText(text: string): string {
  return text
    .replace(/\s*\r?\n\s*(?=[.,!?;:…)\]}»”’。、，！？：；）」』])/gu, "")
    .replace(/\s*\r?\n\s*/g, " ")
    .replace(/ {2,}/g, " ")
    .trim()
}

/** A bare language subtag (`ro`), from a subtag or a BCP-47 tag; `null` otherwise. */
export function readCodevalancheLiveDictationSubtag(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null
  // pt_BR (the POSIX/Windows spelling) is pt-BR, exactly as the turn-end rule reads it.
  const subtag = value.trim().toLowerCase().split(/[-_]/u)[0] ?? ""
  return /^[a-z]{2,3}$/.test(subtag) ? subtag : null
}

const UNSPACED_SCRIPT = /[฀-໿က-႟ក-៿぀-ヿ㐀-䶿一-鿿豈-﫿]/u

function countSpokenUnits(text: string): number {
  const unspaced = [...text].filter((character) => UNSPACED_SCRIPT.test(character)).length
  const words = text.split(/\s+/).filter((word) => word && !UNSPACED_SCRIPT.test(word)).length
  // Two characters of a script written without spaces carry about one word.
  return words + unspaced / 2
}

function wordsOf(text: string): string[] {
  return text.toLowerCase().split(/\s+/).map((word) => word.replace(/[^\p{L}\p{N}]+/gu, "")).filter(Boolean)
}

/** Letters and digits only, lower-cased: what two hearings of the same words share. */
function squash(text: string, mode: "dictation" | "conversation"): string {
  // A quick conversation preview may revise an accent without changing its opening words.
  const opening = mode === "conversation" ? text.normalize("NFD") : text
  return opening.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "")
}

/**
 * The guard on a preview decoded with the shortened encoder (bench on the
 * the reference system, 11–12 Oct 2026, large-v3-turbo). The failures it produced:
 * loops ("to the to the to the", "a, a, a", a sentence twice), a word for
 * seconds of speech ("and" for six seconds), more words than anyone can say
 * in the time, an answer that lost most of what the previous one heard, and
 * one that lost the OPENING the previous preview of the same audio had. Any
 * of those makes the preview "suspect" and it is not shown: the previous one
 * stays until a better one arrives, and the settled phrase replaces both. A
 * false alarm costs one preview, never a word of the settled text.
 */
export function assessCodevalancheLiveDictationText(
  text: string,
  durationMs: number,
  previous: string | null,
  mode: "dictation" | "conversation" = "dictation",
): "ok" | "suspect" {
  const flat = normalizeCodevalancheLiveDictationText(text)
  if (!flat) return "ok"
  const seconds = durationMs / 1000
  const units = countSpokenUnits(flat)
  // The short first Talk window can already contain a couple of quick opening words.
  const rateAllowance = mode === "conversation" ? 2 : 0
  if (seconds >= 1 && units > 5 * seconds + rateAllowance) return "suspect"
  // Nobody dictates one word in three seconds of speech; a half-heard decode does.
  if (seconds >= 3 && units / seconds < 0.5) return "suspect"
  const sentences = flat.toLowerCase().split(/[.!?。！？\n]+/u).map((line) => line.trim()).filter(Boolean)
  const seen = new Set<string>()
  for (const sentence of sentences) {
    if (seen.has(sentence)) return "suspect"
    seen.add(sentence)
  }
  const words = wordsOf(flat)
  // A word or a pair three times running: "the the the", "to the to the to the".
  for (const size of [1, 2]) {
    for (let index = 0; index + 3 * size <= words.length; index += 1) {
      const first = words.slice(index, index + size).join(" ")
      if (first === words.slice(index + size, index + 2 * size).join(" ") && first === words.slice(index + 2 * size, index + 3 * size).join(" ")) {
        return "suspect"
      }
    }
  }
  if (words.length >= 9) {
    const grams = new Map<string, number>()
    for (let index = 0; index + 3 <= words.length; index += 1) {
      const gram = words.slice(index, index + 3).join(" ")
      const count = (grams.get(gram) ?? 0) + 1
      if (count >= 4) return "suspect"
      grams.set(gram, count)
    }
  }
  // The opening said again: "After that, run the… After that, run the…".
  if (words.length >= 8) {
    const opening = words.slice(0, 4).join(" ")
    for (let index = 4; index + 4 <= words.length; index += 1) {
      if (words.slice(index, index + 4).join(" ") === opening) return "suspect"
    }
  }
  if (previous) {
    const before = countSpokenUnits(previous)
    if (before >= 6 && units < before * 0.5) return "suspect"
    // The same audio, heard from the same start, opens the same way. Compared
    // on letters, so it holds for scripts written without spaces too.
    const opened = squash(previous, mode).slice(0, 6)
    if (opened.length >= 4 && !squash(flat, mode).slice(0, 12).includes(opened)) return "suspect"
  }
  return "ok"
}

/**
 * What a provisional line still says once its first part has been settled.
 * The settled text's last two words are looked for in the provisional line;
 * failing that, as many words as were settled are dropped from its front.
 */
export function dropSettledWords(provisional: string, settled: string): string {
  const shown = provisional.split(/\s+/).filter(Boolean)
  const done = wordsOf(settled)
  if (shown.length === 0) return ""
  if (done.length === 0) return shown.join(" ")
  const normalized = shown.map((word) => word.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ""))
  const tail = done.slice(-2)
  // The first match near where the settled words end, not a later repeat.
  for (let index = Math.max(tail.length - 1, done.length - 3); index < normalized.length; index += 1) {
    const window = normalized.slice(index - tail.length + 1, index + 1)
    if (window.join(" ") === tail.join(" ")) return shown.slice(index + 1).join(" ")
  }
  return shown.length > done.length ? shown.slice(done.length).join(" ") : ""
}
