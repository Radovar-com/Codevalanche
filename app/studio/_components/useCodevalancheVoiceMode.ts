"use client"

/**
 * Voice mode: the hook that owns the resources the reducer refuses to.
 *
 * THE SPLIT, AND WHY IT IS WORTH A SECOND FILE.
 * `codevalancheVoiceConversation.ts` decides; this executes. It holds the one
 * microphone session, the one speech engine, the one pending transcription and
 * the one timer, and it does exactly what the effects it is handed say. That
 * boundary is what makes the interesting cases — a pause 100 ms too short, a
 * reply arriving mid-sentence, the assistant hearing itself — reachable in a
 * unit test instead of only by talking at a laptop.
 *
 * WHAT IS DELIBERATELY NOT HERE. No routing decision of its own. Transcription
 * goes through the same route dictation uses, to the destination the user
 * chose in Settings > Voice (this computer, Groq or OpenAI — the bar names it);
 * speaking goes to the voices the shell already exposes. The spoken-reply
 * preferences are Settings > Voice too, handed in as `preferences`.
 *
 * The worklet advances the conversation every 20 ms. Its current state lives
 * in a ref so the next frame sees it immediately. React subscribes to the
 * fields the composer displays, while the animated meter samples its own ref.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import {
  CODEVALANCHE_VOICE_TARGET_SAMPLE_RATE,
  countCodevalancheVoiceFrameSamples,
  encodeCodevalancheVoiceWav,
  measureCodevalancheVoiceDurationMs,
} from "@/lib/codevalanche/voice/codevalancheVoiceAudioFrames.ts"
import { codevalancheVoiceReleaseThreshold } from "@/lib/codevalanche/voice/codevalancheVoiceActivityDetection.ts"
import { useCodevalancheVoiceModeView } from "./useCodevalancheVoiceModeView.ts"
import { focusVoiceMedia } from "./codevalancheVoiceMediaFocus.ts"
import { sameVoiceOrigin, yieldsVoiceFloor } from "@/lib/codevalanche/voice/codevalancheVoiceInterruption.ts"
import { isCodevalancheVoiceIndependentSignal } from "@/lib/codevalanche/voice/codevalancheVoiceConversationEcho.ts"
import { CodevalancheVoiceHearingPreview } from "@/lib/codevalanche/voice/codevalancheVoiceHearingPreview.ts"
import { CODEVALANCHE_VOICE_HANDS_FREE_LANGUAGE_MIN_CONFIDENCE, CODEVALANCHE_VOICE_HANDS_FREE_LANGUAGE_TRUST_MS } from "@/lib/codevalanche/voice/codevalancheVoiceHandsFreeLanguage.ts"
import {
  CODEVALANCHE_VOICE_CONVERSATION_DEFAULT_OPTIONS,
  CODEVALANCHE_VOICE_CONVERSATION_IDLE_STATE,
  clampCodevalancheVoiceTurnEndSilenceMs,
  type CodevalancheVoiceConversationEffect,
  type CodevalancheVoiceConversationEvent,
  type CodevalancheVoiceConversationOptions,
  type CodevalancheVoiceTurnSubmission,
} from "@/lib/codevalanche/voice/codevalancheVoiceConversation.ts"
import {
  normalizeCodevalancheVoiceLanguageTag,
  resolveCodevalancheVoiceSpeechAvailability,
  type CodevalancheVoiceSpeaker,
  type CodevalancheVoiceSpeechOutcome,
  type CodevalancheVoiceSpeechVoice,
} from "@/lib/codevalanche/voice/codevalancheVoiceSpeechSynthesis.ts"
import {
  createCodevalancheVoiceSpeakerForScope, CODEVALANCHE_VOICE_UNREAD_LANGUAGE,
  isCodevalancheNaturalVoicePlayable,
} from "./codevalancheVoiceHostPlayback.ts"
import {
  resolveCodevalancheVoiceTraceForScope,
  roundCodevalancheVoiceTraceLevel,
} from "@/lib/codevalanche/voice/codevalancheVoiceTrace.ts"
import {
  startCodevalancheVoiceCapture,
  CodevalancheVoiceCaptureFailure,
  type CodevalancheVoiceCaptureSession,
} from "./codevalancheComposerVoiceCapture.ts"
import { CodevalancheVoiceOutputMatcher, silenceCodevalancheVoiceEcho } from "../../../lib/codevalanche/voice/codevalancheVoiceOutputMatch.ts"
import { createCodevalancheVoiceNeuralActivityClient, focusDesktopVoiceMedia } from "./codevalancheVoiceNeuralActivityClient.ts"
import { markCodevalancheVoiceHandsFreeConversation } from "@/lib/codevalanche/voice/codevalancheVoiceHandsFreeConversations.ts"
import { preloadCodevalancheVoiceSpokenPhrases } from "./codevalancheVoiceSpokenPhrases.ts"
import {
  prepareCodevalancheVoiceModeSpeechText, continueCodevalancheVoiceModeStream, readCodevalancheVoiceModeSpokenReply, settleCodevalancheVoiceModeLanguage, readCodevalancheVoiceModeStartLanguage,
  startCodevalancheVoiceModeStream, rememberCodevalancheVoiceModeReplyLanguage, reportCodevalancheVoiceModeTurnTimes, noteCodevalancheVoiceModeSpeech, languageForCodevalancheVoiceModeClip, type CodevalancheVoiceModeOpenStream,
} from "./codevalancheVoiceModeHandsFreeSpeech.ts"
import {
  CODEVALANCHE_VOICE_DUCK_GAIN, CODEVALANCHE_VOICE_DUCK_RAMP_MS, CODEVALANCHE_VOICE_RESTORE_RAMP_MS,
  createCodevalancheVoiceModeCues, type CodevalancheVoiceModeCues,
} from "./codevalancheVoiceModeCues.ts"
import { checkCodevalancheVoiceModeOwnVoice, reduceCodevalancheVoiceOwnVoiceTurns } from "./codevalancheVoiceModeOwnVoice.ts"
import {
  CODEVALANCHE_VOICE_MODE_DEFAULT_PREFERENCES,
  type CodevalancheVoiceModePreferences,
} from "./codevalancheVoiceModePreferences.ts"
import {
  CODEVALANCHE_VOICE_PARTIAL_MAX_DECODE_MS,
  type CodevalancheVoiceModeBlocker,
  type CodevalancheVoiceModeInput,
  type CodevalancheVoiceModeSendContext,
  type CodevalancheVoiceModeSpeechProgress,
  type CodevalancheVoiceModeSurface, type VoiceTranscriptionWork, createCodevalancheVoiceSubmissionToken as createVoiceSubmissionToken,
} from "./codevalancheVoiceModeContract.ts"
import {
  claimCodevalancheVoiceMode, readCodevalancheReadAloudPlayback, releaseCodevalancheVoiceMode,
  stopCodevalancheReadAloud, useCodevalancheVoiceModeHeldElsewhere,
} from "./codevalancheVoiceModeOneAtATime.ts"
import { isCodevalancheVoiceDecodeSlow, keepCodevalancheVoiceModeWarm, loadCodevalancheVoiceProbeClip, probeCodevalancheVoiceDecoder, useCodevalancheVoicePreparing } from "./codevalancheVoiceModeWarmth.ts"
import { readCodevalancheStudioFormattingLocale } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import {
  isCodevalancheVoiceLikelyNoSpeechHallucination,
  tidyCodevalancheVoiceHandsFreeTranscript,
} from "../../../lib/codevalanche/voice/codevalancheVoiceHandsFreeLanguage.ts"
import { readCodevalancheVoiceBlockMarker } from "../../../lib/codevalanche/voice/codevalancheVoiceSpokenReply.ts"

export type {
  CodevalancheVoiceModeReply,
  CodevalancheVoiceModeBlocker,
  CodevalancheVoiceModeSendRoute,
  CodevalancheVoiceModeSendContext,
  CodevalancheVoiceModeSpeechProgress,
  CodevalancheVoiceModeInput,
  CodevalancheVoiceModeSurface,
} from "./codevalancheVoiceModeContract.ts"

export type CodevalancheVoiceModeSeams = {
  /** The window-like object that can ask the app for the natural voice and play it. Injected for tests. */
  readonly scope?: unknown
  readonly startCapture?: typeof startCodevalancheVoiceCapture
  readonly createSpeaker?: typeof createCodevalancheVoiceSpeakerForScope
}

/**
 * How long the loop waits for the agent to say something before giving the
 * microphone back. Long, on purpose: a build is not a stall, and taking the
 * turn back while the agent is still working is worse than waiting.
 */
const REPLY_TIMEOUT_MS = 120_000

/**
 * How long to keep waiting once the RUN has ended and no reply has arrived.
 *
 * The long timeout above is for a run that is still working. Once the run is
 * over there is nothing left to wait for, and the reply — if there is going to
 * be one — is already in the transcript or one render away. Without this the
 * loop sat in `thinking` for the full two minutes after any turn that produced
 * no speakable text (a tool-only turn, an empty body, a cancelled run), with
 * the microphone live and every word ignored: hands-free in name only.
 *
 * A reply that lands after this has elapsed is still spoken — `listening` with
 * no open utterance goes straight to `speaking` — so the short wait costs
 * nothing but the microphone coming back.
 */
const REPLY_SETTLE_MS = 1_500

/** How long to wait for `voiceschanged` before calling the voice list final. */
const VOICES_SETTLE_MS = 1_500

function resolveScope(seam: unknown): unknown {
  if (seam) return seam
  return typeof window === "undefined" ? null : window
}

export function useCodevalancheVoiceMode(
  input: CodevalancheVoiceModeInput,
  seams: CodevalancheVoiceModeSeams = {},
): CodevalancheVoiceModeSurface {
  const { view, publishView, submissions, setSubmissions, pendingUtterances } = useCodevalancheVoiceModeView()
  const levelRef = useRef(0)
  const [starting, setStarting] = useState(false)
  const startingRef = useRef(false)
  // One voice conversation per window (`codevalancheVoiceModeOneAtATime.ts`): this hook's claim on it.
  const [stage] = useState(() => ({})), busyElsewhere = useCodevalancheVoiceModeHeldElsewhere(stage)
  const [blocked, setBlocked] = useState<CodevalancheVoiceModeBlocker | null>(null)
  const [preferences, setPreferences] = useState<CodevalancheVoiceModePreferences>(
    CODEVALANCHE_VOICE_MODE_DEFAULT_PREFERENCES,
  )
  const [voices, setVoices] = useState<readonly CodevalancheVoiceSpeechVoice[]>([])
  const [voicesSettled, setVoicesSettled] = useState(false)
  const [deliveryFailed, setDeliveryFailed] = useState(false)
  // A reply the natural voice did not read: "failed", or "language" when it does not speak the reply's language (said on screen; no other voice reads it, 11 Nov 2026).
  const [speechTrouble, setSpeechTrouble] = useState<"failed" | "language" | null>(null)
  // Paused: frames heard as silence, so an open turn ends and nothing new is heard. Turned off by the person, the device itself is then released (R2).
  const [paused, setPaused] = useState(false)
  const pausedRef = useRef(false)
  // Turned off by the person (not a typing hold): the real capture closes as soon as no turn is open, so
  // Windows stops showing the microphone in use, and opens again when turned back on (Sol audit R2, 24 Nov 2026).
  const releaseMicrophoneRef = useRef<"wanted" | "released" | null>(null)
  const captureOptionsRef = useRef<Parameters<typeof startCodevalancheVoiceCapture>[0] | null>(null)
  const sendQueueRef = useRef<Array<{ text: string; capturedAt: string; submissionToken: string; voiceTurn: CodevalancheVoiceTurnSubmission; playbackPlace?: CodevalancheVoiceModeSendContext["playbackPlace"]; superseded?: boolean; /** The composer took it: its conversation may still be created a moment later. */ accepted?: boolean }>>([])
  const sendInFlightRef = useRef(false)
  const sendFailedRef = useRef(false)
  const sendTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const drainSendRef = useRef<() => void>(() => {})

  // Worklet frames and asynchronous completions always reduce the latest conversation.
  const stateRef = useRef(CODEVALANCHE_VOICE_CONVERSATION_IDLE_STATE)
  const preferencesRef = useRef(preferences)
  const captureRef = useRef<CodevalancheVoiceCaptureSession | null>(null)
  const neuralActivityRef = useRef<ReturnType<typeof createCodevalancheVoiceNeuralActivityClient> | null>(null)
  const speakerRef = useRef<CodevalancheVoiceSpeaker | null>(null)
  const outputWarmthRef = useRef<AbortController | null>(null)
  const replyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const languageRef = useRef<string | null>(null)
  // Languages this conversation trusts (`codevalancheVoiceHandsFreeLanguage.ts`),
  // and the one the last partial named, which a final made from it inherits.
  const trustedLanguagesRef = useRef<Set<string> | null>(null)
  const partialLanguageRef = useRef<string | null>(null)
  const languageRefs = useMemo(() => ({ language: languageRef, trusted: trustedLanguagesRef, partial: partialLanguageRef }), [])
  const streamRef = useRef<CodevalancheVoiceModeOpenStream | null>(null)
  // A chunk index only has meaning under the same voice and rate that split
  // the original reply. Settings changes take effect on the next fresh reply.
  const resumeChunkRef = useRef<{
    replyId: string; chunk: number; rate: number; voiceURI: string | null; languageTag: string | null
  } | null>(null)
  // Bumped by every start and every stop. `startCapture` is a promise — the
  // user can press stop, or the panel can unmount, while the browser is still
  // deciding about the microphone — and a session that arrives after that must
  // be cancelled rather than stored, or the microphone stays live with nothing
  // holding a handle to it while the UI says idle.
  const startGenerationRef = useRef(0)
  const sessionAuthorityRef = useRef<{
    sourceSessionId: string; ownerId: string | undefined; nextOwnerId?: string; previousOwnerId?: string; handoffUsed: boolean
  } | null>(null)
  const transcriptionRef = useRef<AbortController | null>(null)
  const transcriptionQueueRef = useRef<VoiceTranscriptionWork[]>([])
  const activeTranscriptionRef = useRef<VoiceTranscriptionWork | null>(null)
  /** The last decode was too slow for partials to pay (see the constant); null until one was measured. */
  const slowDecoderRef = useRef<boolean | null>(null)
  const drainTranscriptionRef = useRef<() => void>(() => {})
  const speechGenerationRef = useRef(0)
  // Latency marks (`CODEVALANCHE_VOICE_TRACE_MARKS`). Plain clock readings in
  // refs: the frame that turns out to be the last voiced one is only known to
  // be the last once the turn has ended, and is recorded then, with its time.
  const traceTurnRef = useRef(0)
  const endpointSubmissionRef = useRef<CodevalancheVoiceTurnSubmission | undefined>(undefined)
  const hearingPreview = useRef(new CodevalancheVoiceHearingPreview())
  const languageLookSeq = useRef<number | undefined>(undefined)
  const lastVoicedAtRef = useRef<number | null>(null)
  const bargeInOnsetAtRef = useRef<number | null>(null)
  const replyTextSeenRef = useRef(new Set<string>())
  // Replies offered while still undecided (their spoken block may be coming), oldest first.
  const heldReplyIdsRef = useRef<string[]>([])
  const firstAudioMarkedRef = useRef(0)
  // Stage 2 cues: synthesized once per voice, rate and language, played the
  // instant a turn ends (no dead air), and silenced the instant someone talks.
  const cuesRef = useRef<CodevalancheVoiceModeCues | null>(null)
  // The last ~200 things the loop did, for the installed binary. Everything
  // that matters about voice mode is inaudible — whether the reply was cut by
  // the engine, by a second reply, or by the microphone hearing the assistant —
  // and none of it is reachable from a renderer console on a packaged shell.
  const dispatchRef = useRef<(event: CodevalancheVoiceConversationEvent) => void>(() => {})
  const cancelHearingPreview = useCallback((transient = false) => {
    if (!hearingPreview.current.armed) return
    hearingPreview.current.cancel(transient)
    cuesRef.current?.stop()
    dispatchRef.current({ kind: "cue-ended" })
  }, [])
  const inputRef = useRef(input)
  inputRef.current = input
  preferencesRef.current = preferences
  const sessionAuthority = sessionAuthorityRef.current
  if (sessionAuthority && sessionAuthority.nextOwnerId !== undefined && sessionAuthority.nextOwnerId === input.ownerId) {
    sessionAuthority.previousOwnerId = sessionAuthority.ownerId
    sessionAuthority.ownerId = sessionAuthority.nextOwnerId
    sessionAuthority.nextOwnerId = undefined
  }
  function isVoiceWorkCurrent(ownerId: string | undefined, generation: number) {
    const authority = sessionAuthorityRef.current
    if (!authority || startGenerationRef.current !== generation) return false
    const currentInput = inputRef.current.ownerId
    return (currentInput === authority.ownerId || currentInput === authority.nextOwnerId && authority.nextOwnerId !== undefined)
      && (ownerId === authority.ownerId || ownerId === authority.previousOwnerId || ownerId === authority.nextOwnerId && authority.nextOwnerId !== undefined)
  }

  // Nothing will answer a refused message (stage 5): the error stays in the chat, the microphone comes back now.
  const giveTurnBack = () => { clearReplyTimer(); cuesRef.current?.clearStillWorking(); dispatchRef.current({ kind: "reply-timeout" }) }
  const giveTurnBackAfterRefusal = () => { sendFailedRef.current = true; setDeliveryFailed(true); giveTurnBack() }
  const drainSoon = () => { sendTimerRef.current = setTimeout(() => { sendTimerRef.current = null; drainSendRef.current() }, 250) }
  drainSendRef.current = () => {
    if (sendInFlightRef.current || sendFailedRef.current || stateRef.current.phase === "idle") return
    // Admission can finish before React adopts the new task route. The old
    // composer would create another task if it received the next utterance.
    if (sessionAuthorityRef.current?.nextOwnerId !== undefined) {
      if (!sendTimerRef.current) drainSoon()
      return
    }
    const item = sendQueueRef.current[0]
    if (!item) return
    const generation = startGenerationRef.current
    const ownerId = inputRef.current.ownerId
    sendInFlightRef.current = true
    let keptInChat = false
    const forget = () => {
      sendQueueRef.current.shift()
      setSubmissions(rows => rows.filter(row => row.submissionToken !== item.submissionToken))
    }
    void Promise.resolve().then(() => {
      if (!isVoiceWorkCurrent(ownerId, generation)) return "refused" as const
      const sourceSessionId = sessionAuthorityRef.current!.sourceSessionId
      return inputRef.current.onSend(item.text, {
        capturedAt: item.capturedAt, sourceSessionId, submissionToken: item.submissionToken, playbackPlace: item.playbackPlace,
        onKeptInChat: () => { keptInChat = true },
        onRouted: (route, steer) => {
          if (!isVoiceWorkCurrent(ownerId, generation) || item.superseded) return
          if (route === "steer" && steer && yieldsVoiceFloor(item.text)) dispatchRef.current({ kind: "redirect-routed", ...steer })
          traceRef.current.record("route", { turn: item.voiceTurn.turn, route })
          // Admission can change from a new run to a steer, or vice versa, after the endpoint.
          cuesRef.current?.request("acknowledgement", item.voiceTurn)
        },
        acknowledgeOwnAdmission: handoff => {
          const authority = sessionAuthorityRef.current
          if (!authority || (!item.accepted && (!sendInFlightRef.current || sendQueueRef.current[0] !== item)) || !isVoiceWorkCurrent(ownerId, generation)
            || authority.handoffUsed || handoff.sourceSessionId !== sourceSessionId || handoff.submissionToken !== item.submissionToken
            || handoff.fromOwnerId !== inputRef.current.ownerId || handoff.fromOwnerId !== authority.ownerId
            || !handoff.toOwnerId || handoff.toOwnerId === handoff.fromOwnerId) return false
          authority.handoffUsed = true
          authority.nextOwnerId = handoff.toOwnerId
          return true
        },
      })
    }).then((outcome) => {
      if (!isVoiceWorkCurrent(ownerId, generation)) return
      if (item.superseded) return forget()
      if (outcome === "busy") return
      if (outcome === "refused" && keptInChat) {
        // Its bubble holds the words and says they did not get through: the microphone comes back for the next ones.
        forget()
        return giveTurnBack()
      }
      if (outcome === "refused") return giveTurnBackAfterRefusal()
      traceRef.current.record("sent", { turn: item.voiceTurn.turn, outcome: outcome ?? "accepted" })
      item.accepted = true; sendQueueRef.current.shift()
      const handedAt = Date.now()
      setSubmissions(rows => rows.map(row => row.submissionToken === item.submissionToken ? { ...row, handedAt } : row))
    }).catch(() => {
      if (!isVoiceWorkCurrent(ownerId, generation)) return
      if (item.superseded) return forget()
      giveTurnBackAfterRefusal()
    }).finally(() => {
      if (!isVoiceWorkCurrent(ownerId, generation)) return
      sendInFlightRef.current = false
      if (sendQueueRef.current.length && !sendFailedRef.current) drainSoon()
    })
  }

  const scope = useMemo(() => resolveScope(seams.scope), [seams.scope])
  // One trace per window, shared across mounts, its reader installed once —
  // see `resolveCodevalancheVoiceTraceForScope`.
  const traceRef = useRef(resolveCodevalancheVoiceTraceForScope(scope))
  const startCapture = seams.startCapture ?? startCodevalancheVoiceCapture

  // THE CUES (`codevalancheVoiceModeCues.ts`): prepared ahead, played the
  // instant a turn ends, silenced the instant someone talks.
  if (!cuesRef.current) {
    cuesRef.current = createCodevalancheVoiceModeCues({
      speaker: () => speakerRef.current,
      preferences: () => preferencesRef.current,
      language: () => languageRef.current ?? readCodevalancheVoiceModeStartLanguage(), // before anyone speaks: the last conversation's language
      generation: () => startGenerationRef.current,
      turn: () => traceTurnRef.current,
      state: () => stateRef.current,
      dispatch: event => dispatchRef.current(event),
      trace: (kind, detail) => traceRef.current.record(kind, detail),
      setTimeout: (run, ms) => setTimeout(run, ms),
      clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
      now: () => Date.now(),
    })
  }
  const cues = cuesRef.current
  useEffect(() => cues.noteActivity(input.activityKind ?? null), [cues, input.activityKind])
  const createSpeaker = seams.createSpeaker ?? createCodevalancheVoiceSpeakerForScope

  // The assistant speaks with the natural voice only, played in the page
  // (echo-cancellable, instantly stoppable). A page that can ask the app for
  // its sound and play it makes speech "supported"; there is no other engine.
  const speechSupported = useMemo(
    () => isCodevalancheNaturalVoicePlayable(scope),
    [scope],
  )

  // The engine only reports its voices once it feels like it, so the list is
  // subscribed to rather than read once. `settled` separates "still loading"
  // from "this machine genuinely has no voices" — different sentences.
  useEffect(() => {
    if (!speechSupported) {
      setVoicesSettled(true)
      return
    }
    const speaker = createSpeaker(scope, {
      setTimeout: (run, delayMs) => setTimeout(run, delayMs),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    })
    speakerRef.current = speaker
    setVoices(speaker.listVoices())
    const unsubscribe = speaker.subscribe(() => {
      setVoices(speaker.listVoices())
      setVoicesSettled(true); if (stateRef.current.phase !== "idle") cuesRef.current?.prepare() // a voice arrived mid-conversation: the cues follow it
    })
    const settleTimer = setTimeout(() => setVoicesSettled(true), VOICES_SETTLE_MS)
    return () => {
      clearTimeout(settleTimer)
      unsubscribe()
      speaker.dispose()
      speakerRef.current = null
    }
  }, [createSpeaker, scope, speechSupported])

  const options = useMemo<CodevalancheVoiceConversationOptions>(
    () => ({
      ...CODEVALANCHE_VOICE_CONVERSATION_DEFAULT_OPTIONS,
      turnEndSilenceMs: clampCodevalancheVoiceTurnEndSilenceMs(preferences.turnEndSilenceMs),
      bargeIn: preferences.bargeIn,
      acknowledgeTurns: true,
      partialEveryMs: 1_000, // live words about every second (owner-approved interface, 23 Oct)
    }),
    [preferences.bargeIn, preferences.turnEndSilenceMs],
  )
  const optionsRef = useRef(options)
  optionsRef.current = options

  const clearReplyTimer = useCallback(() => {
    if (replyTimerRef.current !== null) {
      clearTimeout(replyTimerRef.current)
      replyTimerRef.current = null
    }
  }, [])

  const transcribeFrames = useCallback(async (work: VoiceTranscriptionWork) => {
    const { frames, generation, ownerId } = work
    if (!isVoiceWorkCurrent(ownerId, generation)) return
    const controller = new AbortController()
    transcriptionRef.current = controller
    activeTranscriptionRef.current = work
    const current = () => !controller.signal.aborted
      && transcriptionRef.current === controller
      && isVoiceWorkCurrent(ownerId, generation)
    try {
      const durationMs = measureCodevalancheVoiceDurationMs(countCodevalancheVoiceFrameSamples(frames))
      const wav = encodeCodevalancheVoiceWav(frames)
      const decodeStartedAt = Date.now()
      const detectLiveLanguage = work.partialSeq !== undefined && work.partialPause === false
        && durationMs >= CODEVALANCHE_VOICE_HANDS_FREE_LANGUAGE_TRUST_MS && languageLookSeq.current !== work.partialSeq
      if (detectLiveLanguage) languageLookSeq.current = work.partialSeq
      const sameLanguage = work.partialSeq !== undefined && hearingPreview.current.hasRecentLanguage(work.partialSeq, frames.length, languageRef.current)
      let result = work.known ?? await work.transcribe({
          wav,
          durationMs,
          sampleRate: CODEVALANCHE_VOICE_TARGET_SAMPLE_RATE,
          signal: controller.signal, ...languageForCodevalancheVoiceModeClip(languageRef.current, durationMs, readCodevalancheVoiceModeStartLanguage()), // a short phrase: in the conversation's language, else the last one's
          ...(work.partialSeq !== undefined ? { partial: true, fullQuality: work.partialPause !== false } : {}),
          ...(detectLiveLanguage ? { detectLanguage: true } : {}),
          // Keep the full audio and automatic decoding. Only skip the extra
          // probability pass when this utterance already has recent evidence.
          ...(work.partialPause === true && sameLanguage ? { detectLanguage: false } : {}),
        })
      // A language probability costs Whisper another encoder pass. A live look
      // already required a fast probe. Keep that verdict until the next ordinary
      // decode, so a one-off language check cannot disable the pause reading.
      if (work.known === undefined && !detectLiveLanguage) {
        slowDecoderRef.current = isCodevalancheVoiceDecodeSlow(Date.now() - decodeStartedAt, durationMs, CODEVALANCHE_VOICE_PARTIAL_MAX_DECODE_MS)
      }
      if (!current()) return
      const partial = work.partialSeq !== undefined
      const utterance = stateRef.current.utterance
      if (work.partialSeq !== undefined) {
        if (!utterance || utterance.seq !== work.partialSeq) return
        if (work.partialPause !== false && utterance.pauseThroughFrame !== frames.length) {
          // A phrase may have finished decoding just after the user continued.
          // Keep the words on screen only. Never promote this result to a send.
          if (!utterance.liveText && !utterance.pausePreview && !isCodevalancheVoiceLikelyNoSpeechHallucination({
            text: result.text, noSpeechProbability: result.noSpeechProbability,
            avgLogprob: result.avgLogprob, speechMs: work.speechMs,
          })) {
            dispatchRef.current({ kind: "pause-preview", seq: work.partialSeq, throughFrame: frames.length,
              text: tidyCodevalancheVoiceHandsFreeTranscript(result.text) })
          }
          const language = hearingPreview.current.supersededLanguage(work.partialSeq, frames.length, utterance.frames.length,
            normalizeCodevalancheVoiceLanguageTag(result.detectedLanguage), result.detectedLanguageConfidence ?? null)
          if (language && languageRef.current !== language) {
            languageRef.current = language
            cues.prepare()
          }
          return
        }
      }
      const previousLanguage = languageRef.current
      const settled = await settleCodevalancheVoiceModeLanguage({
        refs: languageRefs, result, partial, durationMs, current,
        redecode: languageTag => {
          traceRef.current.record("transcript_redecode", { turn: work.turn, language: languageTag })
          return work.transcribe({ wav, durationMs, sampleRate: CODEVALANCHE_VOICE_TARGET_SAMPLE_RATE, signal: controller.signal, languageTag })
        },
      })
      if (!settled) return
      result = settled
      if (languageRef.current !== previousLanguage) cues.prepare()
      const hallucinated = isCodevalancheVoiceLikelyNoSpeechHallucination({
        text: result.text,
        noSpeechProbability: result.noSpeechProbability,
        avgLogprob: result.avgLogprob,
        speechMs: work.speechMs,
      })
      const cleanedText = hallucinated ? "" : tidyCodevalancheVoiceHandsFreeTranscript(result.text)
      if (work.partialSeq !== undefined) {
        if (!cleanedText) {
          traceRef.current.record("transcript_partial_filtered", { seq: work.partialSeq, hallucinated })
          return
        }
        traceRef.current.record("transcript_partial", { seq: work.partialSeq, words: cleanedText.split(/\s+/).filter(Boolean).length })
        dispatchRef.current({ kind: "partial-transcribed", seq: work.partialSeq, throughFrame: frames.length,
          text: cleanedText, language: result.detectedLanguage, confidence: result.detectedLanguageConfidence, pause: work.partialPause !== false,
          ...(work.earlyPause ? { policyAfterQuietMs: optionsRef.current.partialPauseMs + Date.now() - decodeStartedAt } : {}) })
        return
      }
      traceRef.current.record("transcript_final", { turn: work.turn, words: cleanedText.split(/\s+/).filter(Boolean).length, fromPartial: work.known !== undefined || work.promoted === true, hallucinated })
      void preloadCodevalancheVoiceSpokenPhrases(languageRef.current)
      // The cues follow the spoken language too, from the next turn on.
      cues.prepare()
      dispatchRef.current({ kind: "transcribed", text: cleanedText, capturedAt: work.capturedAt, submission: work.submission, echoSource: work.echoSource, speechMs: work.speechMs })
    } catch {
      if (!current()) return
      // A partial that failed changes nothing: the turn ends on silence alone.
      if (work.partialSeq !== undefined) return
      // A partial made final failed as a partial: the clip itself still gets its decode.
      if (work.promoted) { transcriptionQueueRef.current.unshift({ ...work, promoted: false, partialPause: undefined }); return }
      dispatchRef.current({ kind: "transcription-failed", echoSource: work.echoSource })
    } finally {
      if (transcriptionRef.current === controller) {
        transcriptionRef.current = null
        activeTranscriptionRef.current = null
        drainTranscriptionRef.current()
      }
    }
  }, [])

  drainTranscriptionRef.current = () => {
    if (transcriptionRef.current || stateRef.current.phase === "idle") return
    const work = transcriptionQueueRef.current.shift()
    if (work) void transcribeFrames(work)
  }

  const runEffect = useCallback(
    (effect: CodevalancheVoiceConversationEffect) => {
      switch (effect.kind) {
        case "transcribe": {
          const turn = ++traceTurnRef.current
          const submission = hearingPreview.current.finish() ?? { turn, submissionToken: createVoiceSubmissionToken() }
          endpointSubmissionRef.current = submission
          if (lastVoicedAtRef.current !== null) traceRef.current.record("speech_end", { turn }, lastVoicedAtRef.current)
          lastVoicedAtRef.current = null
          traceRef.current.record("turn_end", { turn })
          traceRef.current.record("transcribe", { frames: effect.frames.length })
          // A partial is out of date now that the turn has ended: one nobody
          // started is dropped, and one decoding is abandoned so the final
          // transcript never waits behind it.
          // Stage 3: the pause partial that holds every word IS the final one,
          // already decoded or still decoding (then it is kept, not restarted).
          transcriptionQueueRef.current = transcriptionQueueRef.current.filter(work => work.partialSeq === undefined)
          const final = { frames: effect.frames, speechMs: effect.speechMs, echoSource: effect.echoSource ?? null, capturedAt: new Date().toISOString(),
            generation: startGenerationRef.current, ownerId: inputRef.current.ownerId, transcribe: inputRef.current.transcribe,
            submission, turn, ...(effect.fromPartial?.text ? { known: {
              text: effect.fromPartial.text, detectedLanguage: effect.fromPartial.language ?? null, detectedLanguageConfidence: effect.fromPartial.confidence,
            } } : {}) }
          const active = activeTranscriptionRef.current
          if (active?.partialSeq !== undefined && active.partialPause !== false && effect.fromPartial?.text === null
            && active.partialSeq === effect.fromPartial.seq && active.frames.length === effect.fromPartial.throughFrame) {
            Object.assign(active, final, { partialSeq: undefined, promoted: true })
            return
          }
          if (active?.partialSeq !== undefined) {
            transcriptionRef.current?.abort()
            transcriptionRef.current = null
            activeTranscriptionRef.current = null
          }
          transcriptionQueueRef.current.push(final)
          drainTranscriptionRef.current()
          return
        }
        case "transcribe-partial": {
          // Only into an idle decoder: a partial that has to wait is late, and
          // the final transcript must never wait behind one.
          // Live words mid-speech only once a decode proved fast (a GPU); a CPU shows the dots instead.
          if (slowDecoderRef.current || (effect.pause === false && slowDecoderRef.current === null) || transcriptionRef.current || transcriptionQueueRef.current.length > 0) return
          if (effect.early) {
            hearingPreview.current.requestedEarly()
            traceRef.current.record("early-pause-read", { seq: effect.seq, frames: effect.frames.length })
          }
          transcriptionQueueRef.current.push({ partialSeq: effect.seq, partialPause: effect.pause, earlyPause: effect.early, frames: effect.frames, echoSource: null,
            capturedAt: new Date().toISOString(), generation: startGenerationRef.current, ownerId: inputRef.current.ownerId,
            transcribe: inputRef.current.transcribe, turn: traceTurnRef.current + 1 })
          drainTranscriptionRef.current()
          return
        }
        case "acknowledge":
          // Words for an agent already working get their sentence once the send
          // path says where they went (`onRouted`).
          cues.acknowledge(effect.runActive, endpointSubmissionRef.current)
          return
        case "stop-cue": return cues.stop()
        case "check-voice": case "relearn-voice": return checkCodevalancheVoiceModeOwnVoice(neuralActivityRef.current, effect, event => dispatchRef.current(event), traceRef.current, Date.now, scope) // whose voice is it (`codevalancheVoiceModeOwnVoice.ts`)
        case "duck-playback":
          traceRef.current.record("bargein_duck", {})
          speakerRef.current?.setGain?.(CODEVALANCHE_VOICE_DUCK_GAIN, CODEVALANCHE_VOICE_DUCK_RAMP_MS)
          return
        case "restore-playback":
          traceRef.current.record("bargein-restore", {})
          speakerRef.current?.setGain?.(1, CODEVALANCHE_VOICE_RESTORE_RAMP_MS)
          return
        case "send": {
          traceRef.current.record("send", { words: effect.text.split(/\s+/).filter(Boolean).length })
          clearReplyTimer()
          replyTimerRef.current = setTimeout(() => {
            dispatchRef.current({ kind: "reply-timeout" })
          }, REPLY_TIMEOUT_MS)
          // While the agent works: what it is doing, now and then, or "still working" once.
          cues.scheduleStillWorking()
          cues.reserveFirstSentence()
          const voiceTurn = effect.submission ?? { turn: traceTurnRef.current, submissionToken: createVoiceSubmissionToken() }
          const submission = { text: effect.text, capturedAt: effect.capturedAt ?? new Date().toISOString(), submissionToken: voiceTurn.submissionToken }
          const playbackPlace = sendQueueRef.current.length ? undefined : inputRef.current.playbackPlace?.()
          sendQueueRef.current.push({ ...submission, voiceTurn, playbackPlace })
          setSubmissions(rows => [...rows, { ...submission, handedAt: null }])
          drainSendRef.current()
          return
        }
        case "speak": {
          setSpeechTrouble(null)
          // The reply takes over from any cue, at full volume.
          cues.stop()
          cues.clearStillWorking()
          speakerRef.current?.setGain?.(1, 0)
          const generation = startGenerationRef.current
          const speechGeneration = ++speechGenerationRef.current
          const ownerId = inputRef.current.ownerId
          const speaker = speakerRef.current
          if (!speaker) {
            traceRef.current.record("speak-skipped", { replyId: effect.replyId, why: "no-speaker" })
            dispatchRef.current({ kind: "speech-ended" })
            return
          }
          const remembered = resumeChunkRef.current
          const resume = effect.resume && remembered?.replyId === effect.replyId ? remembered : null
          const startChunk = resume?.chunk ?? 0
          const rate = resume ? resume.rate : preferencesRef.current.rate
          const voiceURI = resume ? resume.voiceURI : preferencesRef.current.voiceURI
          resumeChunkRef.current = null
          // The machine hands over the text it was given; the reply may have
          // grown (or finished) since, and the newest version is the one to
          // read — it carries the same id.
          const live = inputRef.current.readReply?.(effect.replyId) ?? inputRef.current.newestReply
          const current = live && live.replyId === effect.replyId
            ? live
            : { replyId: effect.replyId, text: effect.text, complete: true }
          // Read in the language the agent says it speaks (`<voice lang="ro">`);
          // the conversation follows it. `end`: the person asked to close.
          const marker = readCodevalancheVoiceBlockMarker(current.text)
          languageRef.current = rememberCodevalancheVoiceModeReplyLanguage(normalizeCodevalancheVoiceLanguageTag(marker?.language)) ?? languageRef.current
          const languageTag = resume ? resume.languageTag : languageRef.current ?? readCodevalancheVoiceModeStartLanguage() ?? readCodevalancheStudioFormattingLocale() // as the cues: the last conversation's, else the UI's, until someone speaks
          const settle = (outcome: CodevalancheVoiceSpeechOutcome) => {
            if (!isVoiceWorkCurrent(ownerId, generation)
              || speechGeneration !== speechGenerationRef.current
            ) return
            traceRef.current.record("speech-outcome", {
              replyId: effect.replyId,
              outcome: outcome.kind,
              // The chunk the engine stopped on, and the engine's own error
              // string. These two are what tell an "interrupted" caused by
              // our own cancel apart from one the platform invented.
              chunk: outcome.kind === "cancelled" ? outcome.nextChunk : null,
              error: outcome.kind === "failed" ? outcome.error : outcome.kind === "finished" ? outcome.fallbackReason ?? null : null,
            })
            if (outcome.kind === "cancelled") {
              // Remember where the sentence was abandoned so a false-alarm
              // barge-in resumes mid-reply instead of starting it again.
              resumeChunkRef.current = { replyId: effect.replyId, chunk: outcome.nextChunk, rate, voiceURI, languageTag }
              return
            }
            if (outcome.kind === "failed") setSpeechTrouble(outcome.error === CODEVALANCHE_VOICE_UNREAD_LANGUAGE ? "language" : "failed")
            dispatchRef.current({ kind: "speech-ended" })
            if (stateRef.current.phase === "thinking" && stateRef.current.runActive) cues.scheduleStillWorking(true) // said what it will do; the work goes on, and stays narrated
            if (marker?.end || readCodevalancheVoiceBlockMarker(inputRef.current.readReply?.(effect.replyId)?.text ?? "")?.end) {
              // The agent's spoken reply must never close the microphone on its own:
              // a hallucinated farewell ("La revedere") would drop the session without
              // the user's explicit Stop action.
              traceRef.current.record("spoken_end_ignored", { replyId: effect.replyId })
            }
          }
          traceRef.current.record("spoken_block_ready", { replyId: effect.replyId, resume: effect.resume })
          const voice = {
            voiceURI,
            languageTag,
            rate,
            startChunk,
            onPlaybackProgress: (progress: Omit<CodevalancheVoiceModeSpeechProgress, "replyId" | "rate">) => {
              if (isVoiceWorkCurrent(ownerId, generation) && speechGeneration === speechGenerationRef.current) inputRef.current.onSpeechProgress?.({ ...progress, replyId: effect.replyId, rate })
            },
            onPlaybackStateChange: (playing: boolean) => {
              if (!isVoiceWorkCurrent(ownerId, generation)
                || speechGeneration !== speechGenerationRef.current
              ) return
              if (playing && firstAudioMarkedRef.current !== speechGeneration) {
                firstAudioMarkedRef.current = speechGeneration
                cues.resumePreparation()
                traceRef.current.record("first_audio_out", { replyId: effect.replyId, resume: effect.resume }); reportCodevalancheVoiceModeTurnTimes(traceRef.current)
              }
              dispatchRef.current({ kind: playing ? "playback-started" : "playback-stopped" })
            },
          }
          // Only the spoken block (or the short fallback) is read, and it is
          // whole the moment it is known: the rest of the answer stays on screen.
          if (speaker.speakStream) {
            const stream = speaker.speakStream(voice)
            const open = startCodevalancheVoiceModeStream(effect.replyId, stream, current, languageTag)
            streamRef.current = open
            traceRef.current.record("speak", { replyId: effect.replyId, resume: effect.resume, startChunk, sentences: open.consumed.length, streaming: !current.complete })
            void stream.outcome.then((outcome) => {
              if (streamRef.current?.stream === stream) streamRef.current = null
              settle(outcome)
            })
            return
          }
          const spokenText = readCodevalancheVoiceModeSpokenReply(current, languageTag)
            ?? readCodevalancheVoiceModeSpokenReply({ text: current.text, complete: true }, languageTag) ?? ""
          const spoken = prepareCodevalancheVoiceModeSpeechText(spokenText)
          traceRef.current.record("speak", { replyId: effect.replyId, resume: effect.resume, startChunk, chars: spoken.length })
          void speaker.speak({ text: spoken, ...voice }).then(settle)
          return
        }
        case "stop-speaking":
          if (effect.reason === "barge-in") {
            if (bargeInOnsetAtRef.current !== null) traceRef.current.record("bargein_onset", {}, bargeInOnsetAtRef.current)
            traceRef.current.record("bargein_stop", {})
          }
          bargeInOnsetAtRef.current = null
          traceRef.current.record("stop-speaking", { reason: effect.reason, level: roundCodevalancheVoiceTraceLevel(effect.level),
            echoLevel: roundCodevalancheVoiceTraceLevel(effect.echoLevel), threshold: roundCodevalancheVoiceTraceLevel(effect.threshold) })
          speakerRef.current?.cancel()
          speakerRef.current?.setGain?.(1, 0)
          return
        default:
          return
      }
    },
    [clearReplyTimer, transcribeFrames],
  )

  const dispatch = useCallback(
    (event: CodevalancheVoiceConversationEvent) => {
      const previous = stateRef.current
      const preview = hearingPreview.current
      const prior = previous.utterance
      if (event.kind === "analyzed-frames" && prior?.seq !== undefined) {
        preview.analyzed(prior.seq, prior.frames, event.samples, event.probability)
      }
      if (event.kind === "cue-started") preview.started()
      if (event.kind === "cue-ended") preview.ended()
      // Only audio the render reference matched belongs to the assistant. The
      // source keeps its original clock and the next independent onset stays in it.
      if (event.kind === "frame" && previous.utterance && preview.armed && event.frame.outputMatch === "echo") {
        event = { kind: "frame", frame: { ...event.frame, samples: new Int16Array(event.frame.samples.length), rms: 0, peak: 0, speechProbability: 0 } }
      }
      const ordinary = optionsRef.current
      const pauseFrame = event.kind === "frame" ? event.frame : null
      const warmPause = pauseFrame !== null && prior?.seq !== undefined
        && !pausedRef.current && !preferencesRef.current.muted && !previous.runActive && !previous.awaitingRun && !previous.interrupted
        && previous.phase === "listening" && previous.voice?.verdict !== "other" && !previous.pendingReplies.length
        && !previous.pendingTranscriptions && !previous.held && !previous.joining && slowDecoderRef.current === false
        && !transcriptionRef.current && !transcriptionQueueRef.current.length
        && ordinary.turnEndSilenceMs === CODEVALANCHE_VOICE_CONVERSATION_DEFAULT_OPTIONS.turnEndSilenceMs
      const earlyPause = warmPause && prior.pauseThroughFrame === undefined && preview.canReadPause(prior.seq, prior.frames, pauseFrame)
      const canRecheckPause = warmPause && prior.earlyPause === true && Boolean(prior.partialText)
      const deferPause = pauseFrame !== null && activeTranscriptionRef.current?.partialPause === false
      const step = reduceCodevalancheVoiceOwnVoiceTurns(previous, event, earlyPause || canRecheckPause || deferPause || preview.handled
        ? { ...ordinary, earlyPause, canRecheckPause, deferPause, acknowledgeTurns: !preview.handled && ordinary.acknowledgeTurns } : ordinary)
      if (step.state === previous && step.effects.length === 0) return
      // Only transitions, not every one of the fifty frames a second: a trace
      // that records each frame holds a quarter of a second of history.
      if (step.state.phase !== previous.phase) {
        traceRef.current.record("phase", {
          from: previous.phase,
          to: step.state.phase,
          on: event.kind,
          runActive: step.state.runActive,
          echoLevel: roundCodevalancheVoiceTraceLevel(step.state.echoLevel),
          refusal: step.state.lastRefusal,
        })
      }
      if (!previous.utterance && step.state.utterance) {
        lastVoicedAtRef.current = null
        stopCodevalancheReadAloud()
      }
      if ((previous.phase !== "speaking" && step.state.phase === "speaking")
        || (previous.cue !== step.state.cue && step.state.cue !== "none")) stopCodevalancheReadAloud()
      if (event.kind === "frame") {
        // A completed neural batch can add earlier evidence. A live sample's
        // arrival time still measures the last audible frame for this trace.
        const voiced = step.state.utterance?.liveSpeechFrames ?? step.state.utterance?.speechFrames ?? 0
        const previousVoiced = previous.utterance?.liveSpeechFrames ?? previous.utterance?.speechFrames ?? 0
        if (step.state.utterance && voiced > previousVoiced) lastVoicedAtRef.current = noteCodevalancheVoiceModeSpeech(traceRef.current, lastVoicedAtRef.current, Date.now())
        if (step.state.phase === "speaking") {
          if (step.state.loudFrames === 0) bargeInOnsetAtRef.current = null
          else if (previous.loudFrames === 0) bargeInOnsetAtRef.current = Date.now()
        }
      }
      stateRef.current = step.state
      const open = step.state.utterance
      if (prior?.earlyPause && !open?.earlyPause) preview.invalidateEarly()
      if (event.kind === "partial-transcribed" && open?.seq === event.seq
        && open.liveThroughFrame === event.throughFrame && open.liveText === event.text.trim()) {
        const detected = normalizeCodevalancheVoiceLanguageTag(event.language)
        const verified = detected === languageRef.current && (event.confidence ?? 0) >= CODEVALANCHE_VOICE_HANDS_FREE_LANGUAGE_MIN_CONFIDENCE
        preview.transcript(event.seq, event.throughFrame, event.text, verified ? detected : null, event.pause !== false, open.earlyPause === true && event.pause === true)
      }
      publishView(step.state)
      for (const effect of step.effects) runEffect(effect)
      if (open?.seq !== undefined && (event.kind === "frame" || event.kind === "partial-transcribed" && event.pause !== false)) {
        const allowed = !pausedRef.current && !preferencesRef.current.muted
          && step.state.phase === "listening" && !step.state.runActive && !step.state.awaitingRun && !step.state.pendingReplies.length
          && !step.state.joining && !step.state.held && !step.state.pendingTranscriptions && !open.echoSource
          && step.state.voice?.verdict !== "other" && Boolean(speakerRef.current?.readOutputReference)
          && optionsRef.current.turnEndSilenceMs === CODEVALANCHE_VOICE_CONVERSATION_DEFAULT_OPTIONS.turnEndSilenceMs
          && preview.language !== null && preview.language === languageRef.current
        const eligible = allowed && (preview.armed || Boolean(cuesRef.current?.canScheduleAcknowledgement()))
        const decision = event.kind === "frame" ? preview.observe(open.seq, open.frames, eligible) : preview.offer(open.seq, open.frames, eligible)
        if (decision === "cancel") {
          cuesRef.current?.stop()
          dispatchRef.current({ kind: "cue-ended" })
          traceRef.current.record("ack-preview-cancel", { seq: open.seq })
        } else if (typeof decision === "number") {
          if (!speakerRef.current?.readOutputReference?.()) return
          const submission = preview.receipt ?? { turn: traceTurnRef.current + 1, submissionToken: createVoiceSubmissionToken() }
          preview.scheduled(submission)
          if (cuesRef.current?.previewAcknowledgement(decision, submission)) traceRef.current.record("ack-preview", { seq: open.seq, audibleAfterMs: decision, evidence: preview.evidence })
          else preview.ended()
        }
      } else if (preview.armed && (step.state.runActive || step.state.phase === "idle" || !open && previous.utterance && !step.effects.some(effect => effect.kind === "transcribe"))) {
        preview.cancel()
        cuesRef.current?.stop()
        dispatchRef.current({ kind: "cue-ended" })
      }
    },
    [runEffect, publishView],
  )
  dispatchRef.current = dispatch

  const stopRef = useRef<() => void>(() => {})
  const setOutputWarmth = useCallback((enabled: boolean) => {
    if (!enabled) {
      outputWarmthRef.current?.abort()
      outputWarmthRef.current = null
      return
    }
    if (outputWarmthRef.current) return
    const session = new AbortController()
    outputWarmthRef.current = session
    const stopWarming = keepCodevalancheVoiceModeWarm(() => speakerRef.current?.warm?.(session.signal))
    session.signal.addEventListener("abort", stopWarming, { once: true })
  }, [])
  const stop = useCallback(() => {
    hearingPreview.current.finish()
    languageLookSeq.current = undefined
    startGenerationRef.current += 1
    setOutputWarmth(false)
    releaseCodevalancheVoiceMode(stage)
    cuesRef.current?.stop()
    cuesRef.current?.clearStillWorking()
    cuesRef.current?.resumePreparation()
    sessionAuthorityRef.current = null
    startingRef.current = false
    setStarting(false)
    speechGenerationRef.current += 1
    transcriptionRef.current?.abort()
    transcriptionRef.current = null
    transcriptionQueueRef.current = []
    activeTranscriptionRef.current = null
    if (sendTimerRef.current !== null) clearTimeout(sendTimerRef.current)
    sendTimerRef.current = null
    sendQueueRef.current = []
    sendInFlightRef.current = false
    sendFailedRef.current = false
    setSubmissions([])
    setDeliveryFailed(false)
    setSpeechTrouble(null)
    pausedRef.current = false; setPaused(false)
    releaseMicrophoneRef.current = null; captureOptionsRef.current = null
    clearReplyTimer()
    captureRef.current?.cancel()
    captureRef.current = null
    neuralActivityRef.current?.dispose()
    neuralActivityRef.current = null
    speakerRef.current?.cancel()
    streamRef.current = null
    resumeChunkRef.current = null
    heldReplyIdsRef.current = []
    replyTextSeenRef.current.clear()
    levelRef.current = 0
    stateRef.current = CODEVALANCHE_VOICE_CONVERSATION_IDLE_STATE
    publishView(CODEVALANCHE_VOICE_CONVERSATION_IDLE_STATE)
  }, [clearReplyTimer, publishView, setOutputWarmth, stage])
  stopRef.current = stop

  const ownerRef = useRef(input.ownerId)
  useEffect(() => {
    if (ownerRef.current === input.ownerId) return
    const authority = sessionAuthorityRef.current
    const acknowledgedOwnHandoff = Boolean(authority && authority.ownerId === input.ownerId && authority.handoffUsed && authority.previousOwnerId === ownerRef.current)
    ownerRef.current = input.ownerId
    setSpeechTrouble(null)
    if (!acknowledgedOwnHandoff) stop()
  }, [input.ownerId, stop])

  const start = useCallback(async () => {
    if (!claimCodevalancheVoiceMode(stage, () => {
      const { phase, cue, utterance } = stateRef.current
      return !startingRef.current && phase === "listening" && cue === "none" && !utterance
    })) return // another conversation in this window is in voice mode
    const generation = (startGenerationRef.current += 1)
    const ownerId = inputRef.current.ownerId
    sessionAuthorityRef.current = { sourceSessionId: createVoiceSubmissionToken(), ownerId, handoffUsed: false }
    const current = () => isVoiceWorkCurrent(ownerId, generation)
    setBlocked(null)
    setSpeechTrouble(null); languageRef.current = null // a new voice conversation: its language is the one the agent answers in
    startingRef.current = true
    setStarting(true)
    setOutputWarmth(!preferencesRef.current.muted)
    const knownReplyIds = inputRef.current.newestReply ? [inputRef.current.newestReply.replyId] : []
    let neuralActivity: ReturnType<typeof createCodevalancheVoiceNeuralActivityClient> | null = null
    try {
      neuralActivity = createCodevalancheVoiceNeuralActivityClient({
        onAnalyzed: (samples, probability) => {
          if (current() && !pausedRef.current) dispatchRef.current({ kind: "analyzed-frames", samples, probability })
        },
      })
      neuralActivityRef.current = neuralActivity
      const outputMatcher = new CodevalancheVoiceOutputMatcher()
      let readAloudMatcher: CodevalancheVoiceOutputMatcher | null = null
      let lastReadAloud: ReturnType<typeof readCodevalancheReadAloudPlayback> = null
      const readOutput = () => speakerRef.current?.readOutputReference?.() ?? null
      const captureOptions: Parameters<typeof startCodevalancheVoiceCapture>[0] = {
        mode: "conversation",
        deviceId: preferencesRef.current.inputDeviceId ?? null, // the microphone chosen in the composer's menu, as dictation uses
        onFrame: (frame) => {
          if (!current()) return
          if (pausedRef.current) frame = { ...frame, samples: new Int16Array(frame.samples.length), rms: 0, peak: 0 }
          levelRef.current = frame.rms
          if (sendQueueRef.current.length >= 20) return
          const open = stateRef.current.utterance
          const armed = hearingPreview.current.armed
          const previewReference = armed ? readOutput() : null
          if (open && armed && (!previewReference || (stateRef.current.cue === "expected" && hearingPreview.current.resumedBeforeSound(open.frames, frame)))) {
            cancelHearingPreview(Boolean(previewReference))
            traceRef.current.record("ack-preview-cancel", { seq: open.seq ?? 0 })
          }
          const { phase, cue, utterance, activity } = stateRef.current
          const playing = phase === "speaking" || cue === "playing" || (cue === "expected" && hearingPreview.current.armed && Boolean(utterance))
          // Manual playback uses its own reference so its echo cannot be
          // transcribed as the person speaking during hands-free listening.
          const readAloud = !pausedRef.current ? readCodevalancheReadAloudPlayback() : null
          const readAloudOutput = readAloud?.readOutputReference() ?? null
          // A missing render reference must never turn app audio into a prompt.
          if (readAloud && !readAloudOutput) return
          const speakerHasReferenceMethod = typeof speakerRef.current?.readOutputReference === "function"
          const activePlaybackOutput = !readAloud && !pausedRef.current && (stateRef.current.playbackActive || cue === "playing") && speakerHasReferenceMethod
            ? (armed ? previewReference : readOutput())
            : undefined
          // When host natural playback is actively sounding but cannot supply its
          // acoustic reference (e.g. device fallback/suspended graph), mute mic
          // admission for that frame so the app's own voice cannot loop back into chat.
          if (activePlaybackOutput === null) return
          if (readAloud !== lastReadAloud) {
            readAloudMatcher?.reset()
            lastReadAloud = readAloud
          }
          const observed = readAloud
            ? (readAloudMatcher ??= new CodevalancheVoiceOutputMatcher()).prepare(frame, true, () => readAloudOutput)
            : outputMatcher.prepare(frame, !pausedRef.current && playing,
              armed ? () => previewReference : () => (activePlaybackOutput !== undefined ? activePlaybackOutput : readOutput()), !pausedRef.current && utterance?.verifiedOutput === true)
          const capture = readAloud && observed.capture.outputMatch === "echo"
            ? silenceCodevalancheVoiceEcho(observed.capture)
            : observed.capture
          // Spend a shorter native batch where a fresh answer can change who speaks.
          const settling = utterance !== null && (activity.silenceFramesSinceSpeech > 0 || frame.rms <= codevalancheVoiceReleaseThreshold(activity.noiseFloor))
          const preferFresh = playing ? isCodevalancheVoiceIndependentSignal(observed.capture) : settling
          neuralActivity?.observe(observed.neural, !pausedRef.current && phase !== "idle" && !playing, !pausedRef.current && preferFresh)
          dispatchRef.current({ kind: "frame", frame: { ...capture, speechProbability: neuralActivity?.probability() ?? null } })
          if (releaseMicrophoneRef.current === "wanted" && pausedRef.current && stateRef.current.utterance === null && captureRef.current) {
            releaseMicrophoneRef.current = "released"
            const held = captureRef.current
            captureRef.current = null
            held.cancel()
          }
        },
        onDurationExceeded: () => {
          // The capture's own ceiling. The conversation cuts turns long before
          // this, so reaching it means something is stuck; end the session
          // rather than hold a microphone open indefinitely.
          if (!current()) return
          stop()
          setBlocked("capture-failed")
        },
        onFailure: failure => {
          if (!current()) return
          stop()
          setBlocked(failure.reason === "no-input-device" ? "microphone-disconnected" : "capture-failed")
        },
      }
      captureOptionsRef.current = captureOptions
      const session = await startCapture(captureOptions)
      if (!current()) {
        // Stopped (or unmounted) while the browser was still deciding.
        session.cancel()
        neuralActivity?.dispose()
        return
      }
      captureRef.current = session
      // The ready cue belongs after permission and the audio processor settle.
      // A reply arriving during setup is new; only pre-start replies are history.
      dispatchRef.current({ kind: "enable", runActive: inputRef.current.isRunningAgent, knownReplyIds })
      cuesRef.current?.prepare()
    } catch (error) {
      if (!current()) return
      stop()
      const reason = error instanceof CodevalancheVoiceCaptureFailure ? error.reason : null
      setBlocked(reason === "permission-denied" || reason === "no-input-device" ? reason : "capture-failed")
    } finally {
      if (current()) { startingRef.current = false; setStarting(false) }
    }
  }, [cancelHearingPreview, setOutputWarmth, stage, startCapture, stop])

  // Turned back on: the same session hears again through a newly opened capture.
  const reopenMicrophone = useCallback(() => {
    const released = releaseMicrophoneRef.current === "released"
    releaseMicrophoneRef.current = null
    const options = captureOptionsRef.current
    if (!released || !options) return
    const generation = startGenerationRef.current
    startCapture(options).then(session => {
      if (generation !== startGenerationRef.current) { session.cancel(); return }
      if (pausedRef.current) { releaseMicrophoneRef.current = "released"; session.cancel(); return } // turned off again while it opened
      captureRef.current = session
    }, error => {
      if (generation !== startGenerationRef.current) return
      stop()
      const reason = error instanceof CodevalancheVoiceCaptureFailure ? error.reason : null
      setBlocked(reason === "permission-denied" || reason === "no-input-device" ? reason : "capture-failed")
    })
  }, [startCapture, stop])

  const active = view.phase !== "idle"
  // Recognition stays warm while the microphone opens and while Talk is muted.
  const warming = starting || active
  const enginePreparing = useCodevalancheVoicePreparing(warming, () => inputRef.current.warm?.())
  useEffect(() => active && slowDecoderRef.current === null ? probeCodevalancheVoiceDecoder({ probeDecode: inputRef.current.probeDecode, loadClip: loadCodevalancheVoiceProbeClip, maxDecodeMs: CODEVALANCHE_VOICE_PARTIAL_MAX_DECODE_MS, onVerdict: slow => { slowDecoderRef.current ??= slow } }) : undefined, [active])

  // Turns sent while voice mode is on are hands-free turns: the run start reads
  // this mark and gives the harness the hidden voice instruction.
  const focusMedia = active && (!paused || view.phase === "speaking")
  useEffect(() => focusMedia && typeof document !== "undefined" ? focusVoiceMedia(document) : undefined, [focusMedia])
  useEffect(() => {
    if (focusMedia && typeof window !== "undefined" && "codevalancheDesktop" in window) {
      return focusDesktopVoiceMedia(window)
    }
  }, [focusMedia])

  const handsFreeOwnerId = active ? input.ownerId : undefined
  useEffect(() => {
    if (!handsFreeOwnerId) return
    return markCodevalancheVoiceHandsFreeConversation(handsFreeOwnerId)
  }, [handsFreeOwnerId])

  const toggle = useCallback(() => {
    if (stateRef.current.phase !== "idle" || startingRef.current) {
      stop()
      return
    }
    if (!inputRef.current.enabled) {
      setBlocked("no-workspace")
      return
    }
    if (inputRef.current.engine.kind === "none") {
      setBlocked("no-engine")
      return
    }
    void start()
  }, [start, stop])

  // The run signal comes from the panel, not from a promise this hook holds,
  // because the same run can be started from the keyboard, from the queue, or
  // by a session resumed on launch.
  const runActiveRef = useRef(input.isRunningAgent)
  useEffect(() => {
    if (!active) {
      runActiveRef.current = input.isRunningAgent
      return
    }
    if (input.isRunningAgent === runActiveRef.current) return
    runActiveRef.current = input.isRunningAgent
    traceRef.current.record("run", { active: input.isRunningAgent })
    dispatchRef.current({ kind: input.isRunningAgent ? "run-started" : "run-ended" })
    if (input.isRunningAgent) return
    // The run is over. Stop waiting the full two minutes: either the reply is
    // about to arrive (and is spoken from `listening` just the same) or there
    // is none, and either way the microphone belongs back to the user.
    clearReplyTimer()
    replyTimerRef.current = setTimeout(() => {
      dispatchRef.current({ kind: "reply-timeout" })
    }, REPLY_SETTLE_MS)
  }, [active, clearReplyTimer, input.isRunningAgent])

  const speechAvailability = useMemo(
    () =>
      resolveCodevalancheVoiceSpeechAvailability({
        supported: speechSupported,
        voices,
        settled: voicesSettled,
      }),
    [speechSupported, voices, voicesSettled],
  )

  // A reply is offered on every render; `settledReplyIds` inside the machine is
  // what stops it being spoken once per render.
  const canSpeak = speechAvailability.kind === "available" && !preferences.muted
  useEffect(() => {
    if (!active) return
    if (input.readReply) {
      for (const pending of stateRef.current.pendingReplies) {
        const snapshot = input.readReply(pending.replyId)
        if (snapshot && (snapshot.text !== pending.text || !sameVoiceOrigin(snapshot.answer, pending.answer))) {
          dispatchRef.current({ kind: "reply", replyId: pending.replyId, text: snapshot.text, answer: snapshot.answer, canSpeak })
        }
      }
    }
    const reply = input.newestReply
    // A reply already streaming to the speaker: hand over the sentences that
    // ended since the last look, and close the stream when the reply is done
    // — or when the reply went away, so what was said so far is not left
    // hanging mid-stream.
    const open = streamRef.current
    if (open && (!reply || reply.replyId !== open.replyId)) {
      open.stream.finish()
      streamRef.current = null
    }
    if (!reply) return
    if (reply.text.trim() && !replyTextSeenRef.current.has(reply.replyId) && !stateRef.current.settledReplyIds.includes(reply.replyId)) {
      replyTextSeenRef.current.add(reply.replyId)
      traceRef.current.record("agent_first_text", { replyId: reply.replyId })
    }
    // A spoken block still being written gets the sentences that ended since
    // the last look, and is finished when it closes or the reply ends. Once
    // whole, the answer growing on screen after it adds nothing to say.
    if (open && open.replyId === reply.replyId) {
      streamRef.current = continueCodevalancheVoiceModeStream(open, reply, languageRef.current)
      return
    }
    // An unfinished reply is taken as soon as its spoken block has closed (or
    // been cut at its cap), so the voice starts while the agent is still
    // writing; a reply with no block waits to be finished.
    //
    // A reply still undecided is held in its place in line: when a newer one
    // arrives first, the held one goes to the machine first, from its newest
    // snapshot, so replies are said in the order they were written.
    const held = heldReplyIdsRef.current
    const streams = Boolean(speakerRef.current?.speakStream)
    while (canSpeak && held.length > 0 && held[0] !== reply.replyId) {
      const snapshot = input.readReply?.(held[0]) ?? null
      if (snapshot && !snapshot.complete && readCodevalancheVoiceModeSpokenReply(snapshot, languageRef.current, streams) === null) break
      const heldId = held.shift()!
      if (snapshot && !stateRef.current.settledReplyIds.includes(heldId)) {
        dispatchRef.current({ kind: "reply", replyId: heldId, text: snapshot.text, answer: snapshot.answer, canSpeak })
      }
    }
    if (!reply.complete && (!canSpeak || readCodevalancheVoiceModeSpokenReply(reply, languageRef.current, streams) === null)) {
      if (canSpeak && !held.includes(reply.replyId) && !stateRef.current.settledReplyIds.includes(reply.replyId)) held.push(reply.replyId)
      return
    }
    if (held[0] === reply.replyId) held.shift()
    // WAIT FOR THE VOICE LIST. `checking` means the engine has not answered
    // `getVoices()` yet — normal for the first seconds of a session, and
    // bounded by VOICES_SETTLE_MS. Handing the reply over now would settle it
    // with `canSpeak: false`, and the machine settles a reply id exactly once:
    // the reply would be marked dealt-with and NEVER spoken, even though the
    // voices arrive 200 ms later. That is the silent half of "the reply is not
    // converted to speech". `no-voices` and `unsupported` are different — those
    // are final answers, and the loop is meant to carry on in text.
    if (speechAvailability.kind === "checking" && !preferences.muted) return
    clearReplyTimer()
    dispatchRef.current({ kind: "reply", replyId: reply.replyId, text: reply.text, answer: reply.answer, canSpeak })
  }, [active, canSpeak, clearReplyTimer, input.newestReply, input.readReply, input.replyRevision, preferences.muted, speechAvailability.kind])

  useEffect(
    () => () => {
      startGenerationRef.current += 1
      setOutputWarmth(false)
      speechGenerationRef.current += 1
      transcriptionRef.current?.abort()
      transcriptionQueueRef.current = []
      if (sendTimerRef.current !== null) clearTimeout(sendTimerRef.current)
      clearReplyTimer()
      cuesRef.current?.dispose()
      captureRef.current?.cancel()
      neuralActivityRef.current?.dispose()
      speakerRef.current?.cancel()
      releaseCodevalancheVoiceMode(stage)
    },
    [clearReplyTimer, setOutputWarmth, stage],
  )

  /**
   * One way preferences change, whoever changes them. Cancellation alone is
   * not speech-ended — barge-in uses it to resume — so muting abandons the
   * reply being read and gives the turn back immediately.
   */
  const applyPreferences = useCallback((next: CodevalancheVoiceModePreferences) => {
    const current = preferencesRef.current
    if (
      current.voiceURI === next.voiceURI && current.rate === next.rate
      && current.turnEndSilenceMs === next.turnEndSilenceMs
      && current.muted === next.muted && current.bargeIn === next.bargeIn && (current.inputDeviceId ?? null) === (next.inputDeviceId ?? null)
    ) return
    if (next.muted !== current.muted) {
      setOutputWarmth(!next.muted && (startingRef.current || stateRef.current.phase !== "idle"))
    }
    cancelHearingPreview()
    if (next.muted && !current.muted) {
      speechGenerationRef.current += 1
      cuesRef.current?.stop()
      speakerRef.current?.cancel()
      streamRef.current = null
      resumeChunkRef.current = null
      dispatchRef.current({ kind: "speech-muted" })
    }
    preferencesRef.current = next
    if (current.muted && !next.muted && stateRef.current.phase !== "idle") cuesRef.current?.prepare()
    setPreferences(next)
  }, [cancelHearingPreview, setOutputWarmth])

  // Settings > Voice is the home of these preferences (audit V-5); a change
  // saved there reaches a session that is already running.
  const externalPreferences = input.preferences
  useEffect(() => {
    if (externalPreferences) applyPreferences(externalPreferences)
  }, [applyPreferences, externalPreferences])

  const updatePreferences = useCallback(
    (patch: Partial<CodevalancheVoiceModePreferences>) => {
      const next = { ...preferencesRef.current, ...patch }
      applyPreferences(next)
      inputRef.current.onPreferencesChange?.(next)
    },
    [applyPreferences],
  )

  const { transcriptionBacklog, ...visible } = view
  return {
    ...visible,
    active,
    starting, enginePreparing,
    busyElsewhere,
    get level() {
      const { phase } = stateRef.current
      return phase === "listening" || phase === "thinking" ? levelRef.current : 0
    },
    pendingUtterances,
    submissions,
    deliveryFailed,
    speechFailed: speechTrouble === "failed", speechLanguageUnread: speechTrouble === "language",
    paused,
    // `hold`: a pause the composer makes while the person types (it ends on its own); only the person's own "off" closes the device.
    togglePause: (options?: { readonly hold?: boolean }) => {
      pausedRef.current = !pausedRef.current
      if (pausedRef.current) {
        cancelHearingPreview()
        if (!options?.hold) releaseMicrophoneRef.current = "wanted"
      } else reopenMicrophone()
      setPaused(pausedRef.current)
    }, listenToAllVoices: () => dispatchRef.current({ kind: "listen-to-all-voices" }), relearnOwnVoice: () => dispatchRef.current({ kind: "relearn-own-voice" }),
    readOutputLevel: () => speakerRef.current?.readOutputLevel?.() ?? null,
    retryPending: () => { sendFailedRef.current = false; setDeliveryFailed(false); drainSendRef.current() },
    speechAvailability,
    voices,
    preferences,
    blocked: transcriptionBacklog ? "transcription-backlog" : blocked,
    toggle,
    stop,
    updatePreferences,
  }
}
