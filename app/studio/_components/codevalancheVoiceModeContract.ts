/**
 * Voice mode's public contract: what the composer hands `useCodevalancheVoiceMode`
 * and what it gets back. Split out of the hook (hands-free stage 2), which
 * re-exports every name here.
 */

import type { CodevalancheVoiceFrame } from "@/lib/codevalanche/voice/codevalancheVoiceAudioFrames.ts"
import type { CodevalancheVoiceConversationPhase, CodevalancheVoiceConversationRefusal, CodevalancheVoiceConversationState, CodevalancheVoiceTurnSubmission } from "@/lib/codevalanche/voice/codevalancheVoiceConversation.ts"
import type { CodevalancheVoiceSpeechAvailability, CodevalancheVoiceSpeechVoice } from "@/lib/codevalanche/voice/codevalancheVoiceSpeechSynthesis.ts"
import type {
  CodevalancheVoiceEngineResolution,
  CodevalancheVoiceTranscriptionResult,
} from "@/lib/codevalanche/voice/codevalancheVoiceTranscriptionContract.ts"
import type { CodevalancheVoiceModePreferences } from "./codevalancheVoiceModePreferences.ts"

/**
 * A reply the surface believes is the newest thing the agent said. Passed on
 * every render; the machine decides whether it has already dealt with it.
 */
export type CodevalancheVoiceModeReply = {
  readonly answer?: import("../../../lib/contracts/voice/codevalancheVoiceReplyContract.ts").VoiceAnswerOrigin
  readonly replyId: string
  readonly text: string
  /**
   * False while the agent is still writing this reply. An incomplete reply
   * is spoken sentence by sentence when the speaker can stream, and simply
   * waited for otherwise.
   */
  readonly complete: boolean
}

export type CodevalancheVoiceModeBlocker = "no-engine" | "no-workspace" | "capture-failed" | "transcription-backlog"
  | "permission-denied" | "no-input-device" | "microphone-disconnected"
/** Where an utterance went: to the running agent, to the queue behind it, or a new run. */
export type CodevalancheVoiceModeSendRoute = "steer" | "queue" | "run"
export type CodevalancheVoiceSubmission = {
  readonly submissionToken: string
  readonly text: string
  readonly capturedAt: string
  /** Null until the composer accepts these words. */
  readonly handedAt: number | null
}
export const CODEVALANCHE_VOICE_MODE_HANDED_HOLD_MS = 2_500
export type CodevalancheVoiceModeSendContext = {
  playbackPlace?: import("../../../lib/contracts/voice/codevalancheVoiceReplyContract.ts").VoicePlaybackPlace
  capturedAt: string
  sourceSessionId: string
  submissionToken: string
  acknowledgeOwnAdmission(input: { sourceSessionId: string; submissionToken: string; fromOwnerId: string; toOwnerId: string }): boolean
  /** Told once the send path has decided; voice mode says so when it was queued. */
  onRouted?(route: CodevalancheVoiceModeSendRoute, steer?: { runId: string; steerId: string }): void
  /** Told when refused words stand in the chat with their own Send again: voice mode offers no second one. */
  onKeptInChat?(): void
}

export type CodevalancheVoiceModeInput = {
  readonly playbackPlace?: () => import("../../../lib/contracts/voice/codevalancheVoiceReplyContract.ts").VoicePlaybackPlace | undefined
  /** Task that owns this microphone session and its pending asynchronous work. */
  readonly ownerId?: string
  /** Whether the composer can offer voice mode at all (workspace selected). */
  readonly enabled: boolean
  /** The local speech engine verdict, from the same probe dictation uses. */
  readonly engine: CodevalancheVoiceEngineResolution
  readonly isRunningAgent: boolean
  /** What the running agent is doing now, as hands-free can say it (`classifyCodevalancheVoiceProgress`). */
  readonly activityKind?: import("./codevalancheVoiceSpokenPhrases.ts").CodevalancheVoiceProgressKind | null
  readonly newestReply: CodevalancheVoiceModeReply | null
  /** Read an older queued reply from the current transcript, before playback. */
  readonly readReply?: (replyId: string) => CodevalancheVoiceModeReply | null
  readonly replyRevision?: number
  transcribe(clip: {
    wav: Uint8Array
    durationMs: number
    sampleRate: number
    signal?: AbortSignal
    /** A look at the words so far, at a pause; never sent. Abandoned when the turn ends. */
    partial?: boolean
    /** A pause may become the final transcript. It must get the full decoder. */
    fullQuality?: boolean
    /** Report a language from this preview's own audio while retaining the live decoder. */
    detectLanguage?: boolean
    /** Decode in this language instead of detecting it (a short phrase decoded again). */
    languageTag?: string | null
  }): Promise<CodevalancheVoiceTranscriptionResult>
  /** Loads the speech-to-text engine now; called when hands-free starts and while it runs. */
  warm?(): void | Promise<unknown>
  /** Decodes one short sample on the engine on this computer and returns how long it took; absent for a cloud route. */
  probeDecode?(clip: { wav: Uint8Array; durationMs: number; signal?: AbortSignal }): Promise<number | null>
  /** Hands a finished utterance to the composer, which sends it. */
  onSend(text: string, context?: CodevalancheVoiceModeSendContext): "accepted" | "busy" | "refused" | void | Promise<"accepted" | "busy" | "refused" | void>
  /**
   * The spoken-reply preferences from Settings > Voice. Followed live: a
   * change saved in Settings applies to a session already running, and
   * switching "Read replies aloud" off while a reply is being read stops it
   * and gives the turn back, exactly as `updatePreferences({ muted: true })`.
   * Absent, the hook keeps its own copy (the shipped defaults).
   */
  readonly preferences?: CodevalancheVoiceModePreferences
  /** Where `updatePreferences` persists a change. Absent, it only applies it. */
  onPreferencesChange?(next: CodevalancheVoiceModePreferences): void
  /** Each chunk of a reply's spoken summary as its audio really starts and ends (the lit words). */
  onSpeechProgress?(progress: CodevalancheVoiceModeSpeechProgress): void
}

export type CodevalancheVoiceModeSpeechProgress = {
  readonly replyId: string
  readonly chunkIndex: number
  readonly text: string
  readonly state: "started" | "completed" | "interrupted"
  /** The chunk's real audio length, when the speaker knows it. */
  readonly durationMs?: number
  readonly rate: number
}

export type CodevalancheVoiceModeSurface = {
  readonly active: boolean
  readonly starting?: boolean
  /** The speech engine on this computer is still loading: what is said now is kept and written once it is ready. */
  readonly enginePreparing?: boolean
  /** Another conversation in this window is in voice mode: this one offers no start (`codevalancheVoiceModeOneAtATime.ts`). */
  readonly busyElsewhere?: boolean
  readonly phase: CodevalancheVoiceConversationPhase
  readonly playbackStarted?: boolean
  readonly refusal: CodevalancheVoiceConversationRefusal | null
  /** Level of the most recent frame, for the meter. 0 while not listening. */
  readonly level: number
  readonly speechAvailability: CodevalancheVoiceSpeechAvailability
  readonly voices: readonly CodevalancheVoiceSpeechVoice[]
  readonly preferences: CodevalancheVoiceModePreferences
  /** Why voice mode cannot start right now, or null when it can. */
  readonly blocked: CodevalancheVoiceModeBlocker | null
  readonly pendingUtterances?: readonly string[]
  readonly submissions?: readonly CodevalancheVoiceSubmission[]
  readonly deliveryFailed?: boolean
  /** A reply could not be read aloud; the microphone stays available. */
  readonly speechFailed?: boolean
  /** A reply in a language the natural voice does not speak: it stays on screen (no other voice reads it). */
  readonly speechLanguageUnread?: boolean
  /** What the person has said so far in the open utterance, from the latest pause. */
  readonly partialTranscript?: string | null
  /** The assistant's voice is lowered: the person may be talking over it. */
  readonly ducked?: boolean
  /** The loop's own short sentence (acknowledgement, "still working") is sounding. */
  readonly cuePlaying?: boolean
  /** The person has started an utterance that has not been sent yet. */
  readonly hearing?: boolean
  /** Listening is paused: the microphone is not heard, replies are still spoken. */
  readonly paused?: boolean
  /** `hold`: the composer's own pause while the person types; without it the microphone device itself is released. */
  togglePause?(options?: { readonly hold?: boolean }): void
  /** The person asks to be heard whatever the voice comparison says, until voice mode is started again. */
  listenToAllVoices?(): void
  /** The person says the voice that was left out was theirs: it is learned as theirs, and that sentence is heard after all. */
  relearnOwnVoice?(): void
  /** How loud the reply playing now is (0..1); null when the speaker cannot tell. */
  readOutputLevel?(): number | null
  retryPending?(): void
  toggle(): void
  stop(): void
  updatePreferences(patch: Partial<CodevalancheVoiceModePreferences>): void
}

/** The token of one voice session or one spoken message, as the send path matches them. */
export function createCodevalancheVoiceSubmissionToken(): string {
  return Array.from(crypto.getRandomValues(new Uint32Array(4)), value => value.toString(16).padStart(8, "0")).join("")
}

/** One clip on its way to the decoder (the hook's queue item; not part of the composer contract). */
export type VoiceTranscriptionWork = {
  /** A partial transcript of utterance `seq`, asked for at a pause; never sent. */
  partialSeq?: number
  /** False for a live partial asked for mid-speech. */
  partialPause?: boolean
  earlyPause?: boolean
  /** The transcript is already known (the pause partial held every word): nothing to decode. */
  known?: Pick<CodevalancheVoiceTranscriptionResult,
    "text" | "detectedLanguage" | "detectedLanguageConfidence" | "noSpeechProbability" | "avgLogprob">
  /** A pause partial made the final transcript at the turn's end. */
  promoted?: boolean
  frames: readonly CodevalancheVoiceFrame[]
  /** How long speech was heard in `frames` (lone-fragment check). */
  speechMs?: number
  echoSource: CodevalancheVoiceConversationState["interrupted"]
  capturedAt: string
  generation: number
  ownerId: string | undefined
  transcribe: CodevalancheVoiceModeInput["transcribe"]
  submission?: CodevalancheVoiceTurnSubmission
  /** Latency trace: which turn this is, so its marks can be read together. */
  turn: number
}

/**
 * A decode slower than this makes partials a loss: whisper-server does not stop
 * a decode whose request was abandoned, so the final transcript would wait
 * behind a stale partial (CPU, stage 4 probe: 4.2 s alone, 8.2 s after an
 * abandoned one). Past it, voice mode asks for no partials until a decode is
 * fast again. The RX 7800 XT decodes a 6 s sentence in ~0.2 s, a CPU in ~4.4 s.
 */
export const CODEVALANCHE_VOICE_PARTIAL_MAX_DECODE_MS = 1_000
