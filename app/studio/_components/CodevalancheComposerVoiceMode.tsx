"use client"

/**
 * Voice mode in the composer. Since the owner-approved redesign of 9 Nov 2026
 * (mockup https://claude.ai/artifact/UVJW7Cp9JxcZpLutDcKPMn) it starts from the
 * round button in the composer's send slot (or the shortcut), and while it runs
 * that slot holds "Stop" (or, while the person types, a Stop/Send capsule), the
 * placeholder says what is happening and a light behind the composer follows
 * the voice. This component still owns the session; it publishes what the
 * send slot draws through `codevalancheVoiceModeSlot.ts`. The older notes below
 * describe the dock it replaced.
 *
 * THE VISIBLE STATE MACHINE IS THE FEATURE. A hands-free mode where the user
 * cannot tell whether it is listening, thinking, or about to talk over them is
 * unusable — they end up saying "hello?" to find out. The owner-approved
 * interface (23 Oct 2026, mockup https://claude.ai/artifact/2Ls3q1J3rpbujsCrqyMMUq)
 * says it with a living sphere driven by the real level and one word beside it
 * (`CodevalancheVoiceModeDock.tsx`), and puts the words themselves in the chat,
 * where the agent writes (`CodevalancheVoiceModeChat.tsx`): the person's own
 * message forming as they speak, and the reply's spoken summary lighting up as
 * it is said. The composer stays fully usable; its bar only gains "End".
 *
 * ONE MICROPHONE, ONE HOME FOR SETTINGS (owner-approved simplification,
 * 2026-09-23, kept on 23 Oct 2026). The dictation microphone's menu offers
 * "Talk hands-free" (`renderIdle` below hands it the start), and every voice
 * preference lives in Settings > Voice.
 *
 * DEGRADATION IS A NORMAL PATH, NOT AN ERROR. Nowhere to send the voice:
 * starting points at Settings > Voice instead of opening a microphone that will
 * refuse after the user has spoken. No Windows voice: listening and sending
 * still work, and replies stay on screen — said once, on the dock's hint line.
 * No natural voice on a first start: one row offers it before anything starts.
 */

import { codevalancheRouteFetch } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { Button } from "@/components/ui/button"
import { VoiceGlow } from "@/components/ui/voice-live"
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react"
import { createPortal } from "react-dom"

import { translateCodevalancheStudio as studioT, readCodevalancheStudioFormattingLocale } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization.ts"
import type { CodevalancheVoiceEngineResolution } from "@/lib/codevalanche/voice/codevalancheVoiceTranscriptionContract.ts"
import { openCodevalancheVoiceSettings } from "@/lib/codevalanche/voice/codevalancheVoiceModelCatalog.ts"
import {
  CODEVALANCHE_NATURAL_VOICES_CHANGED_EVENT,
  isCodevalancheNaturalVoiceLanguage,
  type CodevalancheNaturalVoiceStatus,
} from "@/lib/codevalanche/voice/codevalancheNaturalVoiceContract.ts"
import { normalizeCodevalancheVoiceLanguageTag } from "@/lib/codevalanche/voice/codevalancheVoiceSpeechSynthesis.ts"
import { readCodevalancheKeyboardSurfaceContext } from "@/lib/ui/keyboard-surface-context.ts"
import {
  resolveCodevalancheKeyboardPlatform,
  type CodevalancheKeyboardPlatform,
} from "@/lib/ui/keyboard-shortcuts.ts"
import { useCodevalancheKeymap } from "@/lib/ui/codevalancheKeymapRuntime.ts"
import {
  formatCodevalancheVoiceModeShortcut,
  resolveCodevalancheVoiceModeShortcut,
} from "./codevalancheVoiceModeShortcut.ts"
import type { CodevalancheVoiceModePreferences } from "./codevalancheVoiceModePreferences.ts"
import {
  useCodevalancheVoiceMode,
  type CodevalancheVoiceModeReply,
  type CodevalancheVoiceModeInput,
  type CodevalancheVoiceModeSeams,
  type CodevalancheVoiceModeSurface,
} from "./useCodevalancheVoiceMode.ts"
import type { CodevalancheVoiceTranscriptionResult } from "@/lib/codevalanche/voice/codevalancheVoiceTranscriptionContract.ts"
import { CodevalancheVoiceModeFirstStart } from "./CodevalancheVoiceModeDock"
import {
  formatCodevalancheVoiceModeStopTitle,
  publishCodevalancheVoiceModeSlot,
  resolveCodevalancheVoiceModeMood,
} from "./codevalancheVoiceModeSlot.ts"
import {
  isCodevalancheVoiceModeShortcutTarget,
  registerCodevalancheVoiceModeComposer,
  useCodevalancheDictationRecording,
  type CodevalancheVoiceModeComposer,
} from "./codevalancheVoiceModeOneAtATime.ts"
import { CodevalancheVoiceModeKaraoke } from "./CodevalancheVoiceModeChat"
import {
  advanceCodevalancheVoiceKaraoke,
  interruptedVoicePlace,
  publishCodevalancheVoiceModeLive,
  setCodevalancheVoiceKaraoke,
  type CodevalancheVoiceKaraoke,
} from "./codevalancheVoiceModeLive.ts"
import {
  getCodevalancheNaturalVoiceStatus,
  installCodevalancheNaturalVoices,
  warmCodevalancheNaturalVoice,
} from "./codevalancheNaturalVoiceClient.ts"
import { prepareCodevalancheVoiceOnIntent } from "./codevalancheVoiceModeWarmth.ts"
import { saveCodevalancheDesktopVoicePatch } from "./useCodevalancheDesktopVoicePreferences.ts"

/** What the idle composer is handed so its microphone menu can start voice mode. */
export type CodevalancheComposerVoiceModeIdleControls = {
  /**
   * The same path as the shortcut: opens Settings > Voice when nothing can take
   * the voice. Null when the selected model cannot hold a hands-free turn, and
   * the entry is then not offered.
   */
  readonly start: (() => void) | null
  /** The live shortcut, as the user has it; `null` when they removed it. */
  readonly shortcutLabel: string | null
  /**
   * The id of the notice saying why voice mode could not start, while one is
   * shown; the microphone points `aria-describedby` at it, so the reason is
   * read with the control the user just used. `null` when nothing blocks.
   */
  readonly noticeId: string | null
  /**
   * While voice mode runs (owner, 9 Nov 2026: the microphone and its menu stay
   * where they are in every state): the microphone turns listening off and on.
   * Absent while voice mode is idle, when it dictates as usual.
   */
  readonly voiceMode?: { readonly paused: boolean; readonly heldByDictation?: boolean; togglePause(): void }
}

/** The natural voice's install, as the first-start row needs it. Seams for tests. */
export type CodevalancheVoiceModeNaturalVoice = {
  readStatus(): Promise<CodevalancheNaturalVoiceStatus | null>
  install(): Promise<CodevalancheNaturalVoiceStatus | null>
  /** Remembers "Continue with the Windows voice" in Settings > Voice. */
  rememberSystemVoice(): Promise<unknown>
}

export type CodevalancheComposerVoiceModeProps = {
  readonly ownerId?: string
  readonly transcriptRef?: RefObject<HTMLElement | null>
  readonly hasSelectedWorkspace: boolean
  readonly readOnlyReason?: string | null
  readonly engine: CodevalancheVoiceEngineResolution
  /** The server has not said yet whether this computer can take the voice: `engine` is not a verdict. */
  readonly engineChecking?: boolean
  /** Ask for a strictly local verdict when the person starts Talk with hosted dictation. */
  readonly requestEngine?: () => void
  readonly isRunningAgent: boolean
  readonly activityKind?: CodevalancheVoiceModeInput["activityKind"]
  readonly newestReply: CodevalancheVoiceModeReply | null
  readonly readReply?: CodevalancheVoiceModeInput["readReply"]
  readonly replyRevision?: number
  transcribe(clip: {
    wav: Uint8Array
    durationMs: number
    sampleRate: number
    signal?: AbortSignal
  }): Promise<CodevalancheVoiceTranscriptionResult>
  warm?: CodevalancheVoiceModeInput["warm"]
  probeDecode?: CodevalancheVoiceModeInput["probeDecode"]
  onSend: import("./useCodevalancheVoiceMode.ts").CodevalancheVoiceModeInput["onSend"]
  /** Where the voice goes, in plain words; the "End" control's tooltip names it (audit V-2). */
  readonly destinationLabel?: string | null
  /** The spoken-reply preferences from Settings > Voice. */
  readonly preferences?: CodevalancheVoiceModePreferences
  /**
   * The dictation control, drawn while voice mode is idle and handed what it
   * needs to offer "Talk hands-free". Nothing is drawn for idle voice mode
   * itself: the microphone's menu is its only door, besides the shortcut.
   */
  readonly renderIdle?: (controls: CodevalancheComposerVoiceModeIdleControls) => ReactNode
  /**
   * Whether the selected model can hold a hands-free turn
   * (`isCodevalancheVoiceHandsFreeSupported`). False hides the entry and stands
   * the shortcut down; a session already running is left to finish.
   */
  readonly handsFreeSupported?: boolean
  /** True while a dictation is recording; the shortcut stands down meanwhile. */
  readonly dictating?: boolean
  /** The person already chose the Windows voice: hands-free no longer offers the natural one. */
  readonly systemVoiceChosen?: boolean
  /** Opens Settings > Voice. Defaults to the shared opener. */
  onOpenVoiceSettings?: () => void
  /** Test seam: the surface is normally built by the hook below. */
  readonly surface?: CodevalancheVoiceModeSurface
  readonly seams?: CodevalancheVoiceModeSeams
  /** Test seam: the natural voice's status and install. */
  readonly naturalVoice?: CodevalancheVoiceModeNaturalVoice | null
}

const REFUSAL_KEYS = {
  "too-short": "studio.remaining.voiceMode.tooShort",
  "empty-transcript": "studio.remaining.voiceMode.notHeard",
  "transcription-failed": "studio.remaining.voiceMode.transcriptionFailed",
  "self-echo": "studio.remaining.voiceMode.selfEcho",
  "lone-fragment": "studio.remaining.voiceMode.notHeard",
  "other-voice": "studio.remaining.voiceMode.ui.otherVoice",
} as const

/** The action beside a notice (retry, listen to all voices): a link in the notice's own line. */
const NOTICE_ACTION_CLASS = "rounded-[var(--cv-radius-control)] underline underline-offset-2 hover:text-[var(--cv-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--codevalanche-teal)]"

/** Refusals voice mode keeps to itself: the person just keeps talking. */
const QUIET_REFUSALS: ReadonlySet<keyof typeof REFUSAL_KEYS> = new Set(["too-short", "empty-transcript", "lone-fragment"])

/** The natural voice's size when the service has not said (Settings > Voice uses the same). */
const APPROX_NATURAL_VOICE_MB = 401
/** How long finished words stay drawn while the composer takes them (it answers within a render or two). */
const ENDED_HOLD_MS = 1_000
/** How long a start pressed before the engine answered still counts once it answers. */
const START_WAITS_FOR_ENGINE_MS = 3_000
/** The Studio's poll law: a status read at most every 5 s, and only while downloading. */
const DOWNLOAD_POLL_MS = 5_000

const DEFAULT_NATURAL_VOICE: CodevalancheVoiceModeNaturalVoice | null = typeof window === "undefined" || typeof window.fetch !== "function" ? null : {
  readStatus: () => getCodevalancheNaturalVoiceStatus({ fetch: codevalancheRouteFetch }).catch(() => null),
  install: () => installCodevalancheNaturalVoices({ fetch: codevalancheRouteFetch }).catch(() => null),
  // The stored flag keeps its name from when "continue" meant the Windows voice (until 11 Nov 2026). It now
  // records that the person chose to go on without downloading the voice, so the question is asked once.
  rememberSystemVoice: () => saveCodevalancheDesktopVoicePatch({ systemVoiceChosen: true }).catch(() => false),
}

/** Whether the app's language is one the natural voice speaks (so offering it is worth a row). */
function appLanguageHasNaturalVoice(): boolean {
  return isCodevalancheNaturalVoiceLanguage(normalizeCodevalancheVoiceLanguageTag(readCodevalancheStudioFormattingLocale()))
}

/**
 * "Listen": a few seconds of the natural voice, generated with it (Supertonic,
 * OpenRAIL-M) and bundled for the languages that have a sample; the others
 * show no "Listen" rather than a voice in another language.
 */
const NATURAL_VOICE_SAMPLE_LANGUAGES: readonly string[] = ["ro", "en"]
export function resolveCodevalancheNaturalVoiceSampleUrl(locale: string): string | null {
  const language = normalizeCodevalancheVoiceLanguageTag(locale)
  return language && NATURAL_VOICE_SAMPLE_LANGUAGES.includes(language) ? `/voice-samples/listen-${language}.webm` : null
}
let naturalVoiceSample: HTMLAudioElement | null = null
function playNaturalVoiceSample(url: string) {
  naturalVoiceSample?.pause()
  naturalVoiceSample = new Audio(url)
  void naturalVoiceSample.play().catch(() => undefined)
}

/**
 * HANDS-FREE IS LOCAL ONLY (owner's rule: no per-minute cost). A cloud engine
 * (the user's own Groq or OpenAI key) still takes dictation, but hands-free
 * listens all the time: it says where to set up the engine on this computer
 * instead of starting.
 */
export function resolveCodevalancheHandsFreeEngine(engine: CodevalancheVoiceEngineResolution): CodevalancheVoiceEngineResolution {
  return engine.kind === "provider"
    ? { kind: "none", reason: "local-not-installed", message: studioT("studio.remaining.voiceMode.localOnly"), offerLocalInstall: true }
    : engine
}

/** The dock lives in a slot above the composer form; a composer without one (tests) draws it in place. */
function useVoiceDockSlot(anchor: RefObject<HTMLElement | null>, wanted: boolean): HTMLElement | null {
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  useLayoutEffect(() => {
    if (!wanted) { setSlot(null); return }
    const form = anchor.current?.closest("form")
    setSlot(form?.parentElement?.querySelector<HTMLElement>("[data-codevalanche-composer-voice-dock-slot]") ?? null)
  }, [anchor, wanted])
  return slot
}

export function CodevalancheComposerVoiceMode(props: CodevalancheComposerVoiceModeProps) {
  const ownerKey = props.ownerId ?? null
  const karaokeRef = useRef<CodevalancheVoiceKaraoke | null>(null)
  // The words voice mode last handed to the composer (`isSpoken` in the slot).
  const spokenRef = useRef<string | null>(null)
  const engine = useMemo(() => resolveCodevalancheHandsFreeEngine(props.engine), [props.engine])
  const hookSurface = useCodevalancheVoiceMode(
    {
      ownerId: props.ownerId,
      enabled: props.hasSelectedWorkspace && !props.readOnlyReason,
      engine,
      isRunningAgent: props.isRunningAgent,
      activityKind: props.activityKind ?? null,
      newestReply: props.newestReply,
      readReply: props.readReply,
      replyRevision: props.replyRevision,
      transcribe: props.transcribe,
      warm: props.warm,
      probeDecode: props.probeDecode,
      playbackPlace: () => interruptedVoicePlace(karaokeRef.current, props.newestReply?.replyId),
      onSend: (text, context) => {
        spokenRef.current = text.trim()
        return props.onSend(text, context)
      },
      preferences: props.preferences,
      onSpeechProgress: (progress) => {
        if (!ownerKey) return
        karaokeRef.current = advanceCodevalancheVoiceKaraoke(karaokeRef.current, progress, performance.now(), progress.rate)
        setCodevalancheVoiceKaraoke(ownerKey, karaokeRef.current)
      },
    },
    props.seams ?? {},
  )
  const voice = props.surface ?? hookSurface
  const panelId = useId()
  const keymap = useCodevalancheKeymap()
  // Read after mount, like capability: the server has no navigator, and a
  // label that differs between the two renders is a hydration mismatch.
  const [platform, setPlatform] = useState<CodevalancheKeyboardPlatform>("other")
  useEffect(() => {
    setPlatform(resolveCodevalancheKeyboardPlatform(typeof navigator === "undefined" ? null : navigator))
  }, [])
  const shortcutLabel = formatCodevalancheVoiceModeShortcut(keymap, platform)

  const engineMissing = props.engine.kind === "none"
  // The same door the dictation install dialog uses, so "Settings > Voice"
  // means one place rather than two.
  const openSettings = props.onOpenVoiceSettings ?? (() => openCodevalancheVoiceSettings())
  const naturalVoice = props.naturalVoice === undefined ? DEFAULT_NATURAL_VOICE : props.naturalVoice

  // THE FIRST START WITHOUT THE NATURAL VOICE. Asked once per start, only in a
  // language the natural voice speaks and only until the person chose; an
  // answer that does not come (no service) starts as before.
  const [offer, setOffer] = useState<{ sizeMb: number; progress: number | null; failed: string | null } | null>(null)
  const offerGenerationRef = useRef(0)
  // A START PRESSED BEFORE THE ENGINE ANSWERED. Each time a composer mounts (a
  // project is opened) or its model changes, it asks the server whether this
  // computer can take the voice, and until the answer comes the engine reads
  // "none". A start pressed in that moment opened Settings > Voice on a
  // computer whose engine is installed. It now waits for the answer and then
  // takes the ordinary path: voice mode, or Settings when there really is none.
  const engineChecking = props.engineChecking === true
  const startAskedAtRef = useRef<number | null>(null)
  // A status read or download that answers after the panel is gone, or after
  // it moved to another conversation, must not open the microphone.
  useEffect(() => () => { offerGenerationRef.current += 1; startAskedAtRef.current = null; setOffer(null) }, [ownerKey])
  const voiceRef = useRef(voice)
  voiceRef.current = voice
  const startOrOffer = useCallback(async () => {
    if (props.systemVoiceChosen || !naturalVoice || !appLanguageHasNaturalVoice()) { voice.toggle(); return }
    const generation = ++offerGenerationRef.current
    const status = await naturalVoice.readStatus()
    if (generation !== offerGenerationRef.current) return
    if (!status || status.state === "ready") { voiceRef.current.toggle(); return }
    const sizeMb = status.totalBytes > 0 ? Math.ceil(status.totalBytes / 1_000_000) : APPROX_NATURAL_VOICE_MB
    const progress = status.state === "downloading" && status.totalBytes > 0 ? Math.floor(status.downloadedBytes / status.totalBytes * 100) : null
    setOffer({ sizeMb, progress, failed: null })
  }, [naturalVoice, props.systemVoiceChosen, voice])

  // ONE VOICE CONVERSATION PER WINDOW (owner, 9 Nov 2026): while another
  // conversation on screen is in voice mode, this composer offers no start (its
  // send slot is the plain Send), its shortcut stands down and an offer row it
  // was showing goes away.
  const heldElsewhere = voice.busyElsewhere === true
  useEffect(() => { if (heldElsewhere) { offerGenerationRef.current += 1; setOffer(null) } }, [heldElsewhere])
  // A dictation recording in ANY composer on screen: nothing starts meanwhile,
  // and a running voice mode stops hearing the microphone (the hold below).
  const dictationRecording = useCodevalancheDictationRecording()
  const dictating = props.dictating === true || dictationRecording
  const dictatingRef = useRef(dictating)
  dictatingRef.current = dictating

  const handleToggle = useCallback(() => {
    if (voice.active || voice.starting) {
      voice.stop()
      return
    }
    // Nothing starts beside a voice conversation, or while a dictation is
    // recording: the button waits like the shortcut does (dictating changes
    // only the microphone, owner, 12 Oct 2026, so the button stays in place).
    if (heldElsewhere || dictatingRef.current) return
    if (offer) { offerGenerationRef.current += 1; setOffer(null); return }
    if (engineChecking) {
      startAskedAtRef.current = Date.now()
      props.requestEngine?.()
      return
    }
    if (engineMissing) {
      openSettings()
      return
    }
    void startOrOffer()
  }, [engineChecking, engineMissing, heldElsewhere, offer, openSettings, props.requestEngine, startOrOffer, voice])

  const continueWithoutVoice = useCallback(() => {
    offerGenerationRef.current += 1
    setOffer(null)
    void naturalVoice?.rememberSystemVoice()
    voiceRef.current.toggle()
  }, [naturalVoice])

  const downloadNaturalVoice = useCallback(async () => {
    if (!naturalVoice) return
    const generation = ++offerGenerationRef.current
    setOffer(current => current ? { ...current, progress: 0, failed: null } : current)
    let status = await naturalVoice.install()
    while (generation === offerGenerationRef.current && status?.state === "downloading") {
      const percent = status.totalBytes > 0 ? Math.floor(status.downloadedBytes / status.totalBytes * 100) : 0
      setOffer(current => current ? { ...current, progress: percent } : current)
      await new Promise(resolve => setTimeout(resolve, DOWNLOAD_POLL_MS))
      if (generation !== offerGenerationRef.current) return
      status = await naturalVoice.readStatus()
    }
    if (generation !== offerGenerationRef.current) return
    if (status?.state === "ready") {
      // The speaker re-reads the status on this event, so the next reply uses the natural voice.
      if (typeof window !== "undefined") window.dispatchEvent(new Event(CODEVALANCHE_NATURAL_VOICES_CHANGED_EVENT))
      setOffer(null)
      voiceRef.current.toggle()
      return
    }
    setOffer(current => current ? { ...current, progress: null, failed: settingsT("settings.voice.naturalDownloadFailed") } : current)
  }, [naturalVoice])

  // ONE toggle path. Holding `voice.toggle` here instead — as this component
  // did until the verifier caught it — let the chord open a microphone on a
  // machine with no whisper engine, where the button correctly opens
  // Settings > Voice.
  const toggleRef = useRef(handleToggle)
  toggleRef.current = handleToggle
  useEffect(() => {
    if (engineChecking) return
    const askedAt = startAskedAtRef.current
    startAskedAtRef.current = null
    if (askedAt !== null && Date.now() - askedAt < START_WAITS_FOR_ENGINE_MS) toggleRef.current()
  }, [engineChecking])
  const activeRef = useRef(voice.active || voice.starting || offer !== null)
  activeRef.current = voice.active || voice.starting || offer !== null
  const keymapRef = useRef(keymap)
  keymapRef.current = keymap
  const heldElsewhereRef = useRef(heldElsewhere)
  heldElsewhereRef.current = heldElsewhere
  // Always on the page, so the shortcut can tell which composer the person is in.
  const anchorRef = useRef<HTMLSpanElement>(null)
  const composerRef = useRef<CodevalancheVoiceModeComposer>({ node: () => anchorRef.current })
  useEffect(() => registerCodevalancheVoiceModeComposer(composerRef.current), [])
  const handsFreeSupported = props.handsFreeSupported !== false
  const handsFreeSupportedRef = useRef(handsFreeSupported)
  handsFreeSupportedRef.current = handsFreeSupported

  // The shortcut is bound at the document so it works from the transcript, the
  // sidebar and the file tree — a hands-free mode you must click into first is
  // not hands-free. It is the registry's `voice-mode` row, matched through the
  // keymap, so paste keeps its keys and the user can move the chord.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // Escape ends the session (D65, 2026-09-06): a mode you can only leave by
      // finding the button again is not a transient state. It yields to every
      // Escape the keyboard registry gives a nearer owner — stop the run from
      // the composer, close a menu or a preview — because those mark it handled.
      if (event.key === "Escape" && activeRef.current && !event.defaultPrevented) {
        event.preventDefault()
        toggleRef.current()
        return
      }
      // Each composer on screen listens here, and one press means one of them:
      // the one in voice mode stops; with none, the one the person is in starts.
      if (event.defaultPrevented) return
      if (!activeRef.current && (dictatingRef.current || heldElsewhereRef.current || !handsFreeSupportedRef.current)) return
      const context = readCodevalancheKeyboardSurfaceContext(document)
      if (!resolveCodevalancheVoiceModeShortcut(event, keymapRef.current, platform, context)) return
      if (!activeRef.current && !isCodevalancheVoiceModeShortcutTarget(composerRef.current, document.activeElement)) return
      event.preventDefault()
      toggleRef.current()
    }
    document.addEventListener("keydown", onKeyDown)
    return () => document.removeEventListener("keydown", onKeyDown)
  }, [platform])

  /**
   * What STOPS voice mode starting, which is the half that must survive an
   * inactive control. Every path in the hook that sets `blocked` either calls
   * `stop()` first or never starts, so this notice shows exactly when these are
   * true, beside the microphone the user just used.
   *
   * NOWHERE TO SEND THE VOICE is said in the engine's own words when it has
   * them — "add your Groq key", "no speech engine on this computer yet" — so
   * the notice is accurate for every destination (audit V-6); the generic
   * sentence covers the rest.
   */
  const blockerNotice = (() => {
    // The composer already displays and announces its read-only reason.
    if (props.readOnlyReason) return null
    if (voice.blocked === "transcription-backlog") return studioT("studio.voice.pauseForTranscription")
    if (voice.blocked === "capture-failed") return studioT("studio.remaining.voiceMode.captureFailed")
    if (voice.blocked === "permission-denied") return studioT("studio.voice.capture.blocked")
    if (voice.blocked === "no-input-device") return studioT("studio.voice.capture.noDevice")
    if (voice.blocked === "microphone-disconnected") return studioT("studio.voice.capture.disconnected")
    if (voice.blocked === "no-engine") {
      return engine.kind === "none" && engine.message.trim().length > 0
        ? engine.message
        : studioT("studio.voice.noEngine")
    }
    if (voice.blocked === "no-workspace") return studioT("studio.remaining.voiceMode.noWorkspace")
    return null
  })()

  // On the dock's hint line, never in the composer: no voice, speech failed,
  // delivery failed (with its retry beside it).
  const notice = useMemo(() => {
    if (blockerNotice) return { text: blockerNotice, urgent: false }
    if (voice.deliveryFailed) return { text: studioT("studio.voice.deliveryFailed"), urgent: true }
    // "Too short" and "not heard" are noise in a hands-free conversation (a cough,
    // a breath): drawn over the light they read as errors (owner, 9 Nov 2026).
    if (voice.refusal && !QUIET_REFUSALS.has(voice.refusal)) return { text: studioT(REFUSAL_KEYS[voice.refusal]), urgent: false }
    if (voice.speechFailed) return { text: settingsT("settings.voice.naturalSpeechFailed"), urgent: true }
    if (voice.speechLanguageUnread) return { text: studioT("studio.remaining.voiceMode.ui.languageNotSpoken"), urgent: false }
    if (voice.speechAvailability.kind === "no-voices" || voice.speechAvailability.kind === "unsupported") {
      return { text: studioT("studio.remaining.voiceMode.noVoices"), urgent: false }
    }
    return null
  }, [blockerNotice, voice.deliveryFailed, voice.refusal, voice.speechAvailability.kind, voice.speechFailed, voice.speechLanguageUnread])

  const running = voice.active || voice.starting === true
  useLiveChatPublishing(ownerKey, voice, running, karaokeRef)

  // TYPING DURING VOICE MODE (owner-approved, 9 Nov 2026): the microphone
  // pauses while there is text in the composer, so it does not hear the keys,
  // and listens again once that text is sent or cleared. Only a pause this
  // made is undone here: a microphone the person turned off stays off.
  //
  // A DICTATION IN ANOTHER COMPOSER pauses it the same way (9 Nov 2026): both
  // listen on the same microphone, and the words dictated into the side chat
  // were heard here and sent to this conversation's agent.
  const [typing, setTypingState] = useState(false)
  const pausedByHoldRef = useRef(false)
  const holdRef = useRef({ typing: false, dictation: false })
  const syncHold = useCallback(() => {
    const current = voiceRef.current
    if (!(current.active || current.starting)) { pausedByHoldRef.current = false; return }
    const wanted = holdRef.current.typing || holdRef.current.dictation
    if (wanted && !pausedByHoldRef.current && !current.paused && current.togglePause) {
      pausedByHoldRef.current = true
      current.togglePause({ hold: true })
    } else if (!wanted && pausedByHoldRef.current) {
      pausedByHoldRef.current = false
      if (current.paused) current.togglePause?.()
    }
  }, [])
  const setTyping = useCallback((next: boolean) => {
    setTypingState(current => (current === next ? current : next))
    holdRef.current.typing = next
    syncHold()
  }, [syncHold])
  useEffect(() => { if (!running) { pausedByHoldRef.current = false; holdRef.current.typing = false; spokenRef.current = null; setTypingState(false) } }, [running])
  const isSpoken = useCallback((text: string) => spokenRef.current !== null && text.trim() === spokenRef.current, [])
  useEffect(() => { holdRef.current.dictation = dictationRecording; syncHold() }, [dictationRecording, running, syncHold])

  // No "Voice mode stopped" toast (owner, 9 Nov 2026): the send slot going
  // back to Send already says it.

  // The send slot (in the editor row) draws voice mode: publish what it needs.
  const mood = resolveCodevalancheVoiceModeMood(voice, typing)
  const levelRef = useRef<() => number | null>(() => null)
  levelRef.current = mood === "speaking" ? () => voice.readOutputLevel?.() ?? null : () => voice.level
  const readLevel = useCallback(() => levelRef.current(), [])
  const stop = useCallback(() => { voiceRef.current.stop() }, [])
  const blockerNoticeId = blockerNotice ? `${panelId}-blocked` : null
  // Where the voice goes, in plain words, named by Stop's tooltip (audit V-2).
  const stopTitle = formatCodevalancheVoiceModeStopTitle(studioT("studio.remaining.voiceMode.stop"), props.destinationLabel, shortcutLabel)
  const startAvailable = handsFreeSupported && !running && !heldElsewhere
  const start = useCallback(() => { toggleRef.current() }, [])
  const prepare = useCallback(() => prepareCodevalancheVoiceOnIntent(() => {
    // The local host checks installation. Never enter the install, capture,
    // agent or device-output paths before the actual click.
    void warmCodevalancheNaturalVoice({ fetch: codevalancheRouteFetch }).catch(() => {})
  }), [])
  const canPrepare = startAvailable && !engineMissing && !engineChecking && !dictating && !offer
    && !props.systemVoiceChosen && naturalVoice === DEFAULT_NATURAL_VOICE && Boolean(naturalVoice)
    && !voice.preferences.muted && !props.readOnlyReason && props.hasSelectedWorkspace
  useLayoutEffect(() => {
    if (!ownerKey) return
    publishCodevalancheVoiceModeSlot(ownerKey, {
      running,
      mood,
      paused: voice.paused === true && !typing,
      preparing: voice.enginePreparing === true,
      start: startAvailable ? start : null,
      startHeld: dictating,
      prepare: canPrepare ? prepare : undefined,
      stop,
      readLevel,
      shortcutLabel,
      stopTitle,
      noticeId: blockerNoticeId,
      setTyping,
      isSpoken,
    })
  }, [ownerKey, running, mood, voice.paused, voice.enginePreparing, typing, dictating, startAvailable, canPrepare, prepare, start, stop, readLevel, shortcutLabel, stopTitle, blockerNoticeId, setTyping, isSpoken])
  useEffect(() => () => { if (ownerKey) publishCodevalancheVoiceModeSlot(ownerKey, null) }, [ownerKey])

  const slot = useVoiceDockSlot(anchorRef, running || offer !== null || Boolean(blockerNotice))
  const anchor = <span ref={anchorRef} hidden data-codevalanche-voice-dock-anchor="" />
  // The light behind the composer. Always mounted, so stopping fades it out
  // (0.6 s) instead of cutting it; absolutely placed against the composer form.
  const glow = <VoiceGlow mood={mood} readLevel={running ? readLevel : null} className="cv-composer-voice-glow" />

  if (!running) {
    const idle = props.renderIdle?.({ start: null, shortcutLabel, noticeId: blockerNoticeId }) ?? null
    const row = offer ? (
      <CodevalancheVoiceModeFirstStart
        sizeMb={offer.sizeMb}
        progress={offer.progress}
        failed={offer.failed}
        onListen={(() => { const url = resolveCodevalancheNaturalVoiceSampleUrl(readCodevalancheStudioFormattingLocale()); return url ? () => playNaturalVoiceSample(url) : null })()}
        onDownload={() => { void downloadNaturalVoice() }}
        onContinue={continueWithoutVoice}
      />
    ) : null
    const blocker = blockerNotice ? (
      <span
        id={blockerNoticeId ?? undefined}
        data-testid="composer-voice-mode-notice"
        role="status"
        aria-live="polite"
        className="block min-w-0 break-words py-1 text-platform-caption text-[var(--codevalanche-neutral-600)]"
        title={blockerNotice}
      >
        {blockerNotice}
      </span>
    ) : null
    // Idle says only what BLOCKS starting. "No Windows voice" is true here too
    // but premature: it is about reading replies aloud, and there are none.
    return (
      <>
        {/* Idle draws nothing of its own; the anchor places the offer row and tells the shortcut where this composer is. */}
        {anchor}
        {glow}
        {idle}
        {blocker && slot ? createPortal(blocker, slot) : blocker}
        {row ? (slot ? createPortal(row, slot) : row) : null}
      </>
    )
  }

  // RETIRED HERE (owner-approved redesign, 9 Nov 2026): the dock with the
  // sphere above the composer and "End" in the run bar. The light behind the
  // composer, the placeholder and the "Stop" pill in the send slot say the same
  // thing. What remains above the composer is a notice, only while one holds
  // (no voice, speech failed, delivery failed with its retry).
  const noticeRow = notice ? (
    <div
      data-testid="composer-voice-mode-bar"
      className="flex min-w-0 flex-wrap items-center justify-center gap-x-2 px-4 pb-2 text-platform-caption text-[var(--cv-fg-muted)]"
    >
      <span
        data-testid="composer-voice-mode-notice"
        role={notice.urgent ? "alert" : "status"}
        aria-live={notice.urgent ? "assertive" : "polite"}
        className="min-w-0"
      >
        {notice.text}
      </span>
      {voice.deliveryFailed && voice.retryPending ? (
        <Button variant="native" size="unstyled" type="button" onClick={voice.retryPending} className={NOTICE_ACTION_CLASS}>
          {studioT("studio.voice.retrySpeech")}
        </Button>
      ) : null}
      {/* Another voice was left out (`codevalancheVoiceOwnVoice.ts`). It was the person: one press, their voice is learned from it and that sentence is heard after all. */}
      {!blockerNotice && !voice.deliveryFailed && voice.refusal === "other-voice" && voice.relearnOwnVoice ? (
        <Button variant="native" size="unstyled" type="button" data-testid="composer-voice-mode-that-was-my-voice" onClick={voice.relearnOwnVoice} className={NOTICE_ACTION_CLASS}>
          {studioT("studio.remaining.voiceMode.ui.thatWasMyVoice")}
        </Button>
      ) : null}
      {/* Or the comparison is not wanted at all: one press and every voice is heard again. */}
      {!blockerNotice && !voice.deliveryFailed && voice.refusal === "other-voice" && voice.listenToAllVoices ? (
        <Button variant="native" size="unstyled" type="button" data-testid="composer-voice-mode-listen-to-all" onClick={voice.listenToAllVoices} className={NOTICE_ACTION_CLASS}>
          {studioT("studio.remaining.voiceMode.ui.listenToAllVoices")}
        </Button>
      ) : null}
    </div>
  ) : null

  return (
    <>
      {anchor}
      {glow}
      {props.renderIdle?.({ start: null, shortcutLabel, noticeId: blockerNoticeId,
        voiceMode: {
          paused: voice.paused === true, heldByDictation: dictationRecording,
          togglePause: () => {
            if (dictationRecording || holdRef.current.dictation) return
            pausedByHoldRef.current = false
            voiceRef.current.togglePause?.()
          },
        } }) ?? null}
      <CodevalancheVoiceModeKaraoke ownerId={ownerKey} transcriptRef={props.transcriptRef} readReply={props.readReply} />
      {noticeRow ? (slot ? createPortal(noticeRow, slot) : noticeRow) : null}
    </>
  )
}

/**
 * Publishes what the chat draws while voice mode runs: the words forming, the
 * utterances waiting for the composer and the one it just took (which becomes
 * a "spoken" message), and clears the lit words when they are no longer true.
 */
function useLiveChatPublishing(
  ownerKey: string | null,
  voice: CodevalancheVoiceModeSurface,
  running: boolean,
  karaokeRef: RefObject<CodevalancheVoiceKaraoke | null>,
) {
  const latestToken = voice.submissions?.at(-1)?.submissionToken
  const lastWordsRef = useRef<{ owner: string | null; text: string | null; previousToken?: string } | null>(null)
  const endedRef = useRef<{ owner: string | null; text: string; at: number; previousToken?: string } | null>(null)
  const hearing = running && voice.hearing === true
  if (!running) {
    endedRef.current = null
    lastWordsRef.current = null
  } else if (!hearing) {
    const last = lastWordsRef.current
    if (last?.text) endedRef.current = { ...last, text: last.text, at: Date.now() }
    lastWordsRef.current = null
  } else {
    endedRef.current = null
    if (!lastWordsRef.current || lastWordsRef.current.owner !== ownerKey) {
      lastWordsRef.current = { owner: ownerKey, text: null, previousToken: latestToken }
    }
    if (voice.partialTranscript) lastWordsRef.current.text = voice.partialTranscript
  }
  const formingText = lastWordsRef.current?.text ?? null
  const settled = voice.phase === "transcribing"
  const waiting = voice.pendingUtterances
  const hasWaiting = Boolean(waiting?.length)

  const [, setEndedTick] = useState(0)
  // A different submission takes over from these forming words even when its
  // final transcription changed the spelling or repeats the previous prompt.
  if (endedRef.current && (endedRef.current.owner !== ownerKey || endedRef.current.previousToken !== latestToken || (!voice.submissions && hasWaiting))) endedRef.current = null
  const ended = endedRef.current && Date.now() - endedRef.current.at < ENDED_HOLD_MS ? endedRef.current : null
  useEffect(() => {
    if (!ended) return
    const timer = setTimeout(() => setEndedTick(tick => tick + 1), ENDED_HOLD_MS)
    return () => clearTimeout(timer)
  }, [ended])

  useLayoutEffect(() => {
    if (!ownerKey) return
    publishCodevalancheVoiceModeLive(ownerKey, running ? {
      forming: hearing ? { text: formingText, settled } : ended ? { text: ended.text, settled: true } : null,
      waiting: waiting ?? [],
      handed: null,
      submissions: voice.submissions,
    } : null)
  }, [ownerKey, running, hearing, formingText, settled, waiting, voice.submissions, ended])

  useEffect(() => () => { if (ownerKey) { publishCodevalancheVoiceModeLive(ownerKey, null); setCodevalancheVoiceKaraoke(ownerKey, null) } }, [ownerKey])

  // The lit words: gone once the reply was said to the end, or voice mode
  // stopped; kept where the voice stopped until the next message goes out.
  const speaking = voice.phase === "speaking"
  useEffect(() => {
    const karaoke = karaokeRef.current
    if (!ownerKey || !karaoke) return
    if (!running || (!speaking && !karaoke.stopped) || (karaoke.stopped && hasWaiting)) {
      karaokeRef.current = null
      setCodevalancheVoiceKaraoke(ownerKey, null)
    }
  }, [karaokeRef, ownerKey, running, speaking, hasWaiting])
}
