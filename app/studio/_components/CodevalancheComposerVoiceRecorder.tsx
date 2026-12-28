"use client"

import { Button } from "@/components/ui/button"
import { SimpleTooltip } from "@/components/ui/tooltip"
import { Spinner } from "@/app/_components/Spinner"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { localizeCodevalancheFailure } from "@/lib/localization/codevalancheLocalizedFailure.ts"
/**
 * The composer's voice control: one microphone that records into the draft.
 *
 * THE SHAPE, AND WHY IT IS THIS SHAPE (owner, 12 Oct 2026: "like Claude").
 * Pressing the microphone turns it ON -- filled, pressed -- and pressing the
 * same microphone again stops. The slot holds Stop and Cancel, with the
 * input level and destination below it. The add button, permission chip and
 * model controls stay where they are. The words
 * themselves are the feedback: they land in the draft, at the caret, while
 * the user speaks (`useCodevalancheComposerLiveDictationRegion`). The
 * composer's own Send also finishes a recording on the way, so dictating and
 * sending is one gesture, not two. Escape throws a recording away, and a
 * refusal is one short line beside the microphone.
 *
 * WHAT THIS FILE OWNS. Only the parts that genuinely need React: the phase and
 * the lifecycle of one capture session. The audio maths
 * (`codevalancheVoiceAudioFrames`), the speech detection
 * (`codevalancheVoiceActivityDetection`), the live session
 * (`codevalancheVoiceLiveDictation`) and the engine choice
 * (`codevalancheVoiceTranscriptionContract`) are pure modules with their own
 * tests. That split is why the failure paths here are short enough to read.
 */

import { reserveVoiceChannel } from "../../../lib/desktop/notifications/desktopSounds.ts"
import { VoiceLevelBars } from "@/components/ui/voice-live"
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react"
import { Mic, MicOff, Settings, X } from "@/components/ui/icons"
import { openCodevalancheVoiceSettings } from "@/lib/codevalanche/voice/codevalancheVoiceModelCatalog.ts"
import { CodevalancheComposerVoiceMenu } from "./CodevalancheComposerVoiceMenu"
import { useCodevalancheComposerVoiceMenuState } from "./useCodevalancheComposerVoiceMenuState.ts"
import { useCodevalancheComposerVoiceHold, type CodevalancheComposerVoiceHoldGesture } from "./useCodevalancheComposerVoiceHold.ts"
import { withCodevalancheVoiceOpenDeadline } from "./codevalancheVoiceOpenDeadline.ts"
import { blockCodevalancheReadAloudForDictation } from "./codevalancheVoiceModeOneAtATime.ts"

import {
  encodeCodevalancheVoiceWav,
  measureCodevalancheVoiceDurationMs,
  countCodevalancheVoiceFrameSamples,
  CODEVALANCHE_VOICE_TARGET_SAMPLE_RATE,
  type CodevalancheVoiceFrame,
} from "@/lib/codevalanche/voice/codevalancheVoiceAudioFrames.ts"
import { selectCodevalancheVoiceSpeechFrames } from "@/lib/codevalanche/voice/codevalancheVoiceActivityDetection.ts"
import { CODEVALANCHE_VOICE_MAX_ENCODED_BYTES } from "@/lib/codevalanche/voice/codevalancheVoiceUploadAdmission.ts"
import type {
  CodevalancheVoiceEngineResolution,
  CodevalancheVoiceTranscriptionResult,
} from "@/lib/codevalanche/voice/codevalancheVoiceTranscriptionContract.ts"
import {
  appendCodevalancheVoiceTranscriptToDraft,
  describeCodevalancheVoiceRecordingStopped,
  detectCodevalancheComposerVoiceCapability,
  normalizeCodevalancheVoiceTranscriptWhitespace,
  resolveCodevalancheComposerVoiceAffordance,
  resolveCodevalancheVoiceEngineDestination,
  type CodevalancheComposerVoiceCapability,
  type CodevalancheVoiceFinishOutcome,
} from "./codevalancheComposerVoiceModel.ts"
export { finishCodevalancheVoiceRecordingThenSubmit } from "./codevalancheComposerVoiceModel.ts"
import {
  startCodevalancheVoiceCapture,
  CodevalancheVoiceCaptureFailure,
  type CodevalancheVoiceCaptureSession,
} from "./codevalancheComposerVoiceCapture.ts"
import { CodevalancheComposerVoiceInstallDialog, type CodevalancheVoiceInstallDialogCloudOffer } from "./CodevalancheComposerVoiceInstallDialog"
import { useCodevalancheStudioUiStateOverride } from "./containers/codevalancheStudioUiStateOverride"
import {
  createCodevalancheVoiceInstallPromptMemory,
  resolveCodevalancheVoiceInstallInvitation,
  resolveCodevalancheVoiceInstallPromptStorage,
  shouldOpenCodevalancheVoiceInstallDialog,
  type CodevalancheVoiceInstallPromptMemory,
} from "./codevalancheComposerVoiceInstallDialogModel.ts"
import { useCodevalancheComposerLiveDictationRegion } from "./useCodevalancheComposerLiveDictationRegion"
import type { CodevalancheComposerLiveDictationBinding } from "./useCodevalancheComposerVoiceDictation"

/**
 * The destination a caller named, or `null` when it named none.
 *
 * `null` RATHER THAN A PLACEHOLDER. "Unknown engine" in the microphone's
 * tooltip is worse than nothing at all, and a placeholder that reads "Local"
 * when the server actually resolved a hosted key would be the single most
 * damaging string in the feature.
 */
export function describeCodevalancheVoiceDestination(label: string | null | undefined): string | null {
  const trimmed = typeof label === "string" ? label.trim() : ""
  return trimmed.length > 0 ? trimmed : null
}

/**
 * Where the microphone sends the voice, in its tooltip and accessible status,
 * idle and live: the caller's label when it passed one, otherwise the
 * destination the server's own engine answer names (audit V-2). A recording
 * can only start on an engine the server resolved, so there is always an
 * honest answer to give.
 */
export function resolveCodevalancheVoiceRecordingDestination(input: {
  readonly engineLabel?: string | null
  readonly engine: CodevalancheVoiceEngineResolution
}): string | null {
  const named = describeCodevalancheVoiceDestination(input.engineLabel)
  if (named) return named
  const destination = resolveCodevalancheVoiceEngineDestination(input.engine)
  if (destination === "local") return studioT("studio.voice.destination.local")
  if (destination === "groq") return studioT("studio.voice.destination.groq")
  if (destination === "openai") return studioT("studio.voice.destination.openai")
  return input.engine.kind === "provider" ? String(input.engine.providerId) : null
}

type RecorderPhase =
  | { kind: "idle" }
  | { kind: "opening" }
  | { kind: "recording" }
  | { kind: "transcribing" }
  | { kind: "refused"; message: string; retryable: boolean; reason?: "permission-denied" }

export type CodevalancheComposerVoiceRecorderProps = {
  words?: import("./dictationWords").DictionaryScope
  hasSelectedWorkspace: boolean
  readOnlyReason?: string | null
  /** Current composer draft; the transcript is appended to it. */
  draft: string
  onDraftChange: (draft: string) => void
  /** Recording ownership and a render-scoped writer for its original draft. */
  ownerId?: string
  onAppendTranscript?: (text: string) => string | void
  readCurrentDraft?: () => string
  syncCurrentDraft?: (draft: string) => void
  /** Injected so this component never has to know about the transport. */
  transcribe: (clip: {
    wav: Uint8Array
    durationMs: number
    sampleRate: number
  }) => Promise<CodevalancheVoiceTranscriptionResult>
  /** Which engine will run, decided by the caller from provider + settings. */
  engine: CodevalancheVoiceEngineResolution
  /**
   * Where the voice goes, in plain words ("On this computer", "Groq",
   * "OpenAI"), in the microphone's tooltip so the user can see it BEFORE they
   * speak. When absent, the destination is named from `engine`, which is the
   * server's own answer — see `resolveCodevalancheVoiceRecordingDestination`.
   */
  engineLabel?: string | null
  /** The notice saying why hands-free could not start, when one is shown. */
  handsFreeNoticeId?: string | null
  /**
   * Voice mode is running (owner, 9 Nov 2026: the microphone and its menu stay
   * in place in every state). The microphone then turns listening off and on;
   * the menu stays as it is.
   */
  voiceMode?: { readonly paused: boolean; readonly heldByDictation?: boolean; togglePause(): void } | null
  /** Opens Settings > Voice. Defaults to the shared opener. */
  onOpenVoiceSettings?: () => void
  /**
   * Lets a host own the first-run install flow. When absent the microphone
   * opens Codevalanche's own install dialog, so the door exists either way.
   */
  onInstallEngine?: () => void
  /**
   * The cloud provider that would take the voice if the person accepts
   * (24 Nov 2026): shown as a warning with its own acceptance in the dialog
   * the microphone opens when this computer has no speech engine.
   */
  cloudOffer?: CodevalancheVoiceInstallDialogCloudOffer | null
  /**
   * Registers a finisher the composer calls when the user presses SEND while
   * still recording. Passing `null` clears it.
   *
   * This is what makes "speak, then hit send" one gesture. Without it the send
   * button would submit a draft that is missing everything just spoken — the
   * most infuriating possible outcome, because the words are gone. The finisher
   * says how the dictation ended, and the composer submits only on
   * `"appended"` (audit V-9): a failed transcription sends nothing.
   */
  onRegisterFinish?: (finish: (() => Promise<CodevalancheVoiceFinishOutcome>) | null) => void
  /** Tells the composer a recording is live (Send finishes it; hands-free waits). */
  onRecordingChange?: (isRecording: boolean) => void
  /** Injected in tests and by hosts that already know their own scope. */
  capability?: CodevalancheComposerVoiceCapability | null
  /** Local gallery recording transport. Keeps preferences, devices, and global shortcuts out of the preview. */
  capturePreview?: typeof startCodevalancheVoiceCapture
  /**
   * LIVE DICTATION (owner, 11 Oct 2026, "like Claude"): the words land in the
   * draft, at the caret, while the user speaks — muted while provisional,
   * settled at each pause; Stop leaves them there to edit or send. Without it
   * the recording is transcribed once, at Stop, and appended.
   */
  liveDictation?: CodevalancheComposerLiveDictationBinding | null
  /** The composer's textarea: where the caret is, and where the words appear. */
  composerTextareaRef?: RefObject<HTMLTextAreaElement | null>
  /** Rewrites the recording owner's draft (on screen or stored) with `compose`. */
  onApplyTranscript?: (compose: (draft: string) => string) => string | void
}

export function CodevalancheComposerVoiceRecorder(input: CodevalancheComposerVoiceRecorderProps) {
  const [detected, setDetected] = useState<CodevalancheComposerVoiceCapability | null>(null)
  const [livePhase, renderPhase] = useState<RecorderPhase>({ kind: "idle" })
  const reservesAudio = !input.capturePreview && (!!input.voiceMode ||
    livePhase.kind === "recording" || livePhase.kind === "transcribing" || livePhase.kind === "opening")
  useEffect(() => reservesAudio ? reserveVoiceChannel() : undefined, [reservesAudio])
  const phaseKindRef = useRef<RecorderPhase["kind"]>("idle")
  const recorderRef = useRef<HTMLDivElement | null>(null)
  const propsRef = useRef(input)
  const resumeFocus = useRef<{ owner: typeof input.ownerId } | null>(null)
  const level = useRef(0)
  const readLevel = useCallback(() => level.current, [])
  const setPhase = useCallback((next: RecorderPhase) => {
    const active = recorderRef.current?.ownerDocument.activeElement
    if (active && recorderRef.current?.contains(active) &&
        active.matches("button:focus-visible:is([data-voice-phase],[data-composer-voice-cancel])")) {
      resumeFocus.current = { owner: propsRef.current.ownerId }
    }
    if (next.kind !== "recording") level.current = 0
    phaseKindRef.current = next.kind
    renderPhase(next)
  }, [])
  useLayoutEffect(() => {
    const move = resumeFocus.current
    resumeFocus.current = null
    const node = recorderRef.current
    if (move && move.owner === input.ownerId && node && node.ownerDocument.activeElement === node.ownerDocument.body) {
      node.querySelector<HTMLButtonElement>("button[data-voice-phase]")?.focus({ preventScroll: true })
    }
  }, [livePhase.kind, input.ownerId])
  const { capturePreview } = input
  const uiStateOverride = useCodevalancheStudioUiStateOverride(!capturePreview)
  const simulatedPhase = uiStateOverride?.voiceDictation?.phase ?? null
  const [installDialogOpen, setInstallDialogOpen] = useState(false)
  const [installPromptDismissed, setInstallPromptDismissed] = useState(false)
  const installPromptMemoryRef = useRef<CodevalancheVoiceInstallPromptMemory | null>(null)
  const refusalId = useId()
  const [menuOpen, setMenuOpen] = useState(false)
  const [hintGap, setHintGap] = useState(64)
  // Place the hint above the draft, even when it has grown to several lines.
  // Read layout only when a hint can open, never while audio is arriving.
  const positionHint = (event: { currentTarget: HTMLElement }) => {
    const trigger = event.currentTarget
    const surface = trigger.closest(".cv-composer-context-row")?.parentElement?.querySelector(".cv-composer-surface")
    if (surface) setHintGap(Math.max(6, Math.ceil(trigger.getBoundingClientRect().top - surface.getBoundingClientRect().top + 6)))
  }
  const menu = useCodevalancheComposerVoiceMenuState({ open: menuOpen, enabled: !capturePreview })
  // Read when a recording starts, so a microphone chosen a moment ago is the one that opens.
  const voicePreferencesRef = useRef(menu.voice)
  voicePreferencesRef.current = menu.voice

  const holdingRef = useRef<CodevalancheComposerVoiceHoldGesture | null>(null)
  const sessionRef = useRef<CodevalancheVoiceCaptureSession | null>(null)
  const releaseReadAloudBlockRef = useRef<(() => void) | null>(null)
  const releaseReadAloudBlock = useCallback(() => {
    releaseReadAloudBlockRef.current?.()
    releaseReadAloudBlockRef.current = null
  }, [])
  const finishingRef = useRef<Promise<CodevalancheVoiceFinishOutcome> | null>(null)
  // A newly committed destination/writer must be the one the next click binds.
  propsRef.current = input
  const ownerRef = useRef({ id: input.ownerId })
  if (ownerRef.current.id !== input.ownerId) ownerRef.current = { id: input.ownerId }
  const recordingOwnerRef = useRef<{ owner: object; input: CodevalancheComposerVoiceRecorderProps } | null>(null)
  // Finishing A may outlive navigation to B, or even a return to A.
  // The pending operation keeps its original writer, never the new controls.
  const away = recordingOwnerRef.current !== null && recordingOwnerRef.current.owner !== ownerRef.current
  const awaitingOther = away && livePhase.kind !== "idle" && livePhase.kind !== "refused"
  const phase: RecorderPhase = simulatedPhase ?? (away ? { kind: "idle" } : livePhase)
  const generationRef = useRef(0)
  const mountedRef = useRef(false)
  const appendedDraftRef = useRef<string | null>(null)
  // The capture's duration cap finishes a live dictation; the finisher is
  // declared after the capture starts, so the cap reaches it through here.
  const finishRecordingRef = useRef<(() => Promise<CodevalancheVoiceFinishOutcome>) | null>(null)
  const liveRegion = useCodevalancheComposerLiveDictationRegion({ propsRef, ownerRef, recordingOwnerRef, generationRef })

  // The recorder owns the phase; the composer only needs to know that a
  // recording is live, so Send finishes it first and hands-free waits.
  const isRecording = phase.kind === "recording"
  useEffect(() => {
    input.onRecordingChange?.(isRecording)
    return () => {
      if (isRecording) input.onRecordingChange?.(false)
    }
  }, [input.onRecordingChange, isRecording])

  // Capability is measured after mount, never during render: reading the audio
  // globals during render makes the server and client disagree about what to
  // show, which React reports as a hydration error.
  useEffect(() => {
    if (!capturePreview) setDetected(detectCodevalancheComposerVoiceCapability(globalThis))
  }, [capturePreview])

  // Session storage is read after mount for the same reason capability is: a
  // scope that throws on the property access would take the whole composer down
  // during render, over the remembered setup preference.
  useEffect(() => {
    if (capturePreview) return
    const memory = createCodevalancheVoiceInstallPromptMemory(
      resolveCodevalancheVoiceInstallPromptStorage(globalThis),
    )
    installPromptMemoryRef.current = memory
    if (memory.wasDismissed()) setInstallPromptDismissed(true)
  }, [capturePreview])

  const capability = input.capability === undefined ? detected : input.capability
  // While the system prompt is outstanding, B's engine can still be loading.
  // That is not a cancellation of A's request. Keep its guard until it settles.
  const captureInput = livePhase.kind === "opening" || livePhase.kind === "recording" || livePhase.kind === "transcribing"
    ? recordingOwnerRef.current?.input ?? input : input
  const affordance = resolveCodevalancheComposerVoiceAffordance({
    capability,
    engine: captureInput.engine,
    hasSelectedWorkspace: input.hasSelectedWorkspace,
    readOnlyReason: input.readOnlyReason,
  })
  const invitation = resolveCodevalancheVoiceInstallInvitation(affordance)

  const openInstallDialog = useCallback(() => {
    // The gate lives in the model so "an engine is already installed" cannot be
    // answered differently by the button and by whatever opens it next.
    if (
      !shouldOpenCodevalancheVoiceInstallDialog({
        invitation,
        trigger: "explicit",
        wasDismissed: installPromptDismissed,
      })
    ) {
      return
    }
    const host = propsRef.current.onInstallEngine
    if (host) {
      host()
      return
    }
    setInstallDialogOpen(true)
  }, [installPromptDismissed, invitation])

  const dismissInstallPrompt = useCallback(() => {
    installPromptMemoryRef.current?.rememberDismissal()
    setInstallPromptDismissed(true)
  }, [])

  /** Stops the hardware and drops the session. Safe to call twice. */
  const teardown = useCallback(() => {
    generationRef.current += 1
    holdingRef.current = null
    // Words already settled stay in the draft; provisional ones do not.
    liveRegion.close("keep-settled")
    sessionRef.current?.cancel()
    sessionRef.current = null
    releaseReadAloudBlock()
    finishingRef.current = null
  }, [liveRegion, releaseReadAloudBlock])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      teardown()
    }
  }, [teardown])

  const refuse = useCallback((
    message: string,
    retryable = true,
    reason?: "permission-denied",
  ) => {
    teardown()
    setPhase({ kind: "refused", message, retryable, reason })
  }, [setPhase, teardown])

  const startRecording = useCallback(async () => {
    if (sessionRef.current || affordance.state !== "enabled") return
    const generation = generationRef.current + 1
    generationRef.current = generation
    const owner = ownerRef.current
    recordingOwnerRef.current = { owner, input: propsRef.current }
    appendedDraftRef.current = null
    setPhase({ kind: "opening" })
    if (!capturePreview) {
      releaseReadAloudBlock()
      releaseReadAloudBlockRef.current = blockCodevalancheReadAloudForDictation()
    }

    // Live dictation opens its region at the caret now, before the first frame.
    liveRegion.begin(generation)

    let session: CodevalancheVoiceCaptureSession
    try {
      session = await withCodevalancheVoiceOpenDeadline((capturePreview ?? startCodevalancheVoiceCapture)({
        deviceId: voicePreferencesRef.current.inputDeviceId ?? null,
        onFrame: (frame) => {
          if (generationRef.current !== generation || ownerRef.current !== owner) return
          level.current = frame.rms
          liveRegion.pushFrame(frame)
        },
        onDurationExceeded: () => {
          if (generationRef.current !== generation) return
          // THE CAP FINISHES A LIVE DICTATION, IT DOES NOT THROW IT AWAY. The
          // five minutes count silence too, so the cap usually trips while the
          // user is mid-sentence, with that sentence on screen in muted words.
          // RETIRED HERE: `refuse` for every mode, whose teardown discarded
          // the live session -- the phrase being spoken and the settle request
          // already in flight -- and took the muted words out of the draft.
          // Finishing is what Stop does: the tail settles into the draft, and
          // the limit line explains why the microphone stopped by itself.
          // Through `finishRecording`, so a Send pressed meanwhile waits on
          // this same finish. A finish already running is the user's own Stop
          // or Send, so it needs no notice. The batch path still refuses.
          const finish = finishRecordingRef.current
          if (liveRegion.isLive() && sessionRef.current && finish) {
            if (finishingRef.current) return
            void finish().then((outcome) => {
              if (outcome !== "appended" || generationRef.current !== generation || !mountedRef.current) return
              setPhase({ kind: "refused", message: studioT("studio.voice.refusal.timeLimit"), retryable: false })
            })
            return
          }
          refuse(studioT("studio.voice.refusal.timeLimit"), false)
        },
        onFailure: (failure) => {
          if (generationRef.current !== generation) return
          refuse(localizeCodevalancheFailure(failure.message, studioT("studio.voice.refusal.openFailed"), studioT), true, failure.reason === "permission-denied" ? "permission-denied" : undefined)
        },
      }))
    } catch (error) {
      if (generationRef.current !== generation || !mountedRef.current) return
      liveRegion.close("keep-settled")
      releaseReadAloudBlock()
      if (ownerRef.current !== owner) { setPhase({ kind: "idle" }); return }
      const failure = error instanceof CodevalancheVoiceCaptureFailure ? error : null
      const message = failure ? localizeCodevalancheFailure(failure.message, studioT("studio.voice.refusal.openFailed"), studioT) : studioT("studio.voice.refusal.openFailed")
      setPhase({
        kind: "refused",
        message,
        retryable: true,
        reason: failure?.reason === "permission-denied" ? "permission-denied" : undefined,
      })
      return
    }

    // A permission prompt cannot be cancelled by script, so the session can
    // arrive after the user has already moved on. Closing it here is what stops
    // the operating system's microphone light from coming on with nothing
    // watching it.
    if (generationRef.current !== generation || !mountedRef.current) {
      session.cancel()
      return
    }

    if (ownerRef.current !== owner) {
      session.cancel()
      liveRegion.close("keep-settled")
      releaseReadAloudBlock()
      setPhase({ kind: "idle" })
      return
    }
    sessionRef.current = session
    liveRegion.opened()
    // No clock: nothing on screen counts the seconds, and the 5-minute limit
    // is the capture's own (`onDurationExceeded`).
    setPhase({ kind: "recording" })
  }, [affordance.state, capturePreview, liveRegion, refuse, releaseReadAloudBlock, setPhase])

  /**
   * Stops, trims silence, encodes, transcribes, appends.
   *
   * Returns rather than throwing on refusal: both callers (the stop button and
   * the composer's send button) need the recorder to end in a visible, typed
   * state, never in a rejected promise nobody is awaiting. The outcome tells
   * the send button whether there is anything to send (audit V-9).
   */
  const finishRecordingWork = useCallback(async (): Promise<CodevalancheVoiceFinishOutcome> => {
    const session = sessionRef.current
    if (!session) return "cancelled"
    const recording = recordingOwnerRef.current
    const generation = generationRef.current
    setPhase({ kind: "transcribing" })

    // LIVE: most words are already in the draft. Stop settles the rest — the
    // phrase still being spoken — and leaves everything there to edit or send.
    if (liveRegion.isLive()) {
      let capturedLive: readonly CodevalancheVoiceFrame[]
      try {
        capturedLive = await session.stop()
        if (sessionRef.current === session) {
          sessionRef.current = null
          releaseReadAloudBlock()
        }
      } catch {
        refuse(studioT("studio.voice.refusal.finishFailed"))
        return "failed"
      }
      if (generationRef.current !== generation || !mountedRef.current) return "cancelled"
      const settled = await liveRegion.finish(capturedLive, () => generationRef.current === generation && mountedRef.current)
      if (!settled) return "cancelled"
      const { outcome, written } = settled
      const ownerCurrent = !recording || recording.owner === ownerRef.current
      if ((ownerCurrent ? propsRef.current : recording?.input)?.readOnlyReason) return "cancelled"
      if (outcome.kind === "appended") {
        // What Send compares with the textarea before it submits (V-9).
        appendedDraftRef.current = propsRef.current.composerTextareaRef?.current?.value ?? written
        setPhase({ kind: "idle" })
        return ownerCurrent ? "appended" : "cancelled"
      }
      if (!ownerCurrent || outcome.kind === "discarded") {
        setPhase({ kind: "idle" })
        return "cancelled"
      }
      if (outcome.kind === "no-speech") {
        refuse(studioT("studio.voice.refusal.noSpeech"))
        return "failed"
      }
      // Settled words stay in the draft; the refusal says why the rest did not.
      refuse(localizeCodevalancheFailure(outcome.message, studioT("studio.voice.refusal.transcribeFailed"), studioT))
      return "failed"
    }

    let captured: readonly CodevalancheVoiceFrame[]
    try {
      captured = await session.stop()
      if (sessionRef.current === session) {
        sessionRef.current = null
        releaseReadAloudBlock()
      }
    } catch {
      refuse(studioT("studio.voice.refusal.finishFailed"))
      return "failed"
    }
    if (generationRef.current !== generation || !mountedRef.current) return "cancelled"

    // Silence is removed BEFORE the engine sees it. Whisper does not return
    // "nothing" for a quiet room — it returns invented sentences.
    const { frames, hasSpeech } = selectCodevalancheVoiceSpeechFrames(captured)
    if (!hasSpeech) {
      refuse(studioT("studio.voice.refusal.noSpeech"))
      return "failed"
    }

    const wav = encodeCodevalancheVoiceWav(frames, CODEVALANCHE_VOICE_TARGET_SAMPLE_RATE)
    if (wav.byteLength > CODEVALANCHE_VOICE_MAX_ENCODED_BYTES) {
      refuse(studioT("studio.voice.refusal.tooLarge"), false)
      return "failed"
    }
    const durationMs = measureCodevalancheVoiceDurationMs(countCodevalancheVoiceFrameSamples(frames))

    let transcribeReturned = false
    try {
      const result = await (recording?.input ?? propsRef.current).transcribe({
        wav,
        durationMs,
        sampleRate: CODEVALANCHE_VOICE_TARGET_SAMPLE_RATE,
      })
      transcribeReturned = true
      if (generationRef.current !== generation || !mountedRef.current) return "cancelled"
      // An empty transcript added nothing, so it is a refusal like silence:
      // "appended" would let the send button send a draft without the words.
      if (normalizeCodevalancheVoiceTranscriptWhitespace(result.text).length === 0) {
        if (recording && recording.owner !== ownerRef.current) { setPhase({ kind: "idle" }); return "cancelled" }
        refuse(studioT("studio.voice.refusal.noSpeech"))
        return "failed"
      }
      const ownerCurrent = !recording || recording.owner === ownerRef.current
      if ((ownerCurrent ? propsRef.current : recording?.input)?.readOnlyReason) return "cancelled"
      if (ownerCurrent) {
        const props = propsRef.current
        const fallback = appendCodevalancheVoiceTranscriptToDraft(props.readCurrentDraft?.() ?? props.draft, result.text)
        // The original callback releases its submitted-prompt guard even for
        // an explicit dictation that repeats the preceding submitted text.
        const committed = props.onAppendTranscript?.(result.text)
        const next = typeof committed === "string" ? committed : fallback
        if (typeof committed !== "string") props.onDraftChange(next)
        props.syncCurrentDraft?.(next)
        appendedDraftRef.current = next
      } else if (recording?.input.onAppendTranscript) {
        recording.input.onAppendTranscript(result.text)
      }
      setPhase({ kind: "idle" })
      return ownerCurrent ? "appended" : "cancelled"
    } catch (error) {
      if (generationRef.current !== generation || !mountedRef.current) return "cancelled"
      if (recording && recording.owner !== ownerRef.current) { setPhase({ kind: "idle" }); return "cancelled" }
      // A failed transcription is a visible, typed refusal — not a button that
      // quietly returns to idle with the user's words gone. #191: what `transcribe`
      // rejects with is already the reader's sentence (it names the cause: "add a key",
      // "install the engine"; a transport failure is worded in the dictation hook); an
      // exception from anywhere else in this block is not, so its own English is never
      // the refusal.
      refuse(transcribeReturned || !(error instanceof Error) || !error.message ? studioT("studio.voice.refusal.transcribeFailed") : localizeCodevalancheFailure(error.message, studioT("studio.voice.refusal.transcribeFailed"), studioT))
      return "failed"
    }
  }, [liveRegion, refuse, releaseReadAloudBlock, setPhase])

  const finishRecording = useCallback((): Promise<CodevalancheVoiceFinishOutcome> => {
    if (finishingRef.current) return finishingRef.current
    const pending = finishRecordingWork()
    finishingRef.current = pending
    const release = () => { if (finishingRef.current === pending) finishingRef.current = null }
    void pending.then(release, release)
    return pending
  }, [finishRecordingWork])
  finishRecordingRef.current = finishRecording

  const registeredFinish = useMemo(() => Object.assign(finishRecording, {
    getCommittedDraft: () => appendedDraftRef.current,
  }), [finishRecording])

  useEffect(() => {
    if (livePhase.kind === "recording" && recordingOwnerRef.current?.owner !== ownerRef.current) void finishRecording()
  }, [input.ownerId, livePhase.kind, finishRecording])

  // Discard: the recording is thrown away, and so are the words it wrote — the
  // draft goes back to what the user had (the integrator's decision, 11 Oct
  // 2026). Reached by Escape, by pressing the microphone while it is still
  // opening, and by dismissing a refusal.
  const discardRecording = useCallback(() => {
    liveRegion.close("restore")
    teardown()
    setPhase({ kind: "idle" })
  }, [liveRegion, setPhase, teardown])

  /**
   * THE SAME MICROPHONE STARTS AND STOPS (owner, 12 Oct 2026, "like Claude").
   * Recording: stop, and the words stay in the draft. Opening: nothing was
   * heard yet, so the attempt is abandoned. Transcribing: the user's last
   * words are in flight, so a second press (a double click on stop) does
   * nothing rather than throw them away. Otherwise -- idle or after a refusal
   * -- it starts, which is also how a refusal is retried.
   */
  const pressMicrophone = useCallback(() => {
    if (livePhase.kind === "recording") {
      void finishRecording()
      return
    }
    if (livePhase.kind === "opening") {
      discardRecording()
      return
    }
    if (livePhase.kind === "transcribing") return
    void startRecording()
  }, [discardRecording, finishRecording, livePhase.kind, startRecording])

  const holdToRecord = menu.voice.holdToRecord === true
  const { endHold, holdHandlers } = useCodevalancheComposerVoiceHold({
    enabled: holdToRecord, canStart: !awaitingOther && affordance.state === "enabled", holdingRef, phaseKindRef, recorderRef,
    startRecording, finishRecording, discardRecording,
  })

  // Escape leaves the microphone (D69): while it is opening or recording, the
  // key throws the recording away. Not while transcribing - that is the
  // user's words in flight - and never when something closer to the key
  // already handled it.
  const discardRef = useRef(discardRecording)
  discardRef.current = discardRecording
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || recordingOwnerRef.current?.owner !== ownerRef.current) return
      if (phaseKindRef.current !== "opening" && phaseKindRef.current !== "recording") return
      event.preventDefault()
      discardRef.current()
    }
    if (capturePreview) return
    document.addEventListener("keydown", onKeyDown)
    return () => document.removeEventListener("keydown", onKeyDown)
  }, [capturePreview])

  // The composer needs to finish an in-flight recording before it submits.
  // Explicit Stop keeps the same finisher until transcription commits/refuses.
  const hasPendingVoiceFinish = !away && (livePhase.kind === "recording" || livePhase.kind === "transcribing")
  useEffect(() => {
    const register = input.onRegisterFinish
    if (!register) return
    if (hasPendingVoiceFinish) {
      register(registeredFinish)
      return () => register(null)
    }
    register(null)
    return undefined
  }, [registeredFinish, input.onRegisterFinish, hasPendingVoiceFinish])

  // The same blockers that prevent a start also revoke an active capture, so
  // navigating away or starting a run cannot leave the microphone open.
  useEffect(() => {
    if (affordance.state === "enabled") return
    // An archive opened after Stop cannot revoke the previous draft's final
    // transcript. Respect read-only changes on the original conversation,
    // including a return to it before the request completes.
    const ownsDraft = recordingOwnerRef.current?.input.ownerId === input.ownerId
    if (livePhase.kind === "recording" || livePhase.kind === "opening" || (ownsDraft && input.readOnlyReason && livePhase.kind === "transcribing")) {
      teardown()
      setPhase({
        kind: "refused",
        message:
          affordance.state === "disabled"
            ? describeCodevalancheVoiceRecordingStopped(affordance.disabledReason)
            : studioT("studio.voice.recordingUnavailable"),
        retryable: false,
      })
    }
  }, [affordance, input.ownerId, input.readOnlyReason, livePhase.kind, setPhase, teardown])

  // Where this microphone sends the voice. Computed from the server's engine
  // answer when the caller passed no label, so every recording names it.
  const visibleInput = away ? input : captureInput
  const destination = resolveCodevalancheVoiceRecordingDestination({
    engineLabel: visibleInput.engineLabel,
    engine: visibleInput.engine,
  })

  // The ▾ beside the microphone: its own file (`CodevalancheComposerVoiceMenu`).
  const voiceMenu = capturePreview ? null : (
    <CodevalancheComposerVoiceMenu
      words={input.words}
      listening={Boolean(input.voiceMode && !input.voiceMode.paused)}
      unavailableReason={affordance.disabledReason}
      hintGap={hintGap}
      positionHint={positionHint}
      standalone={invitation.kind !== "install" && !input.voiceMode && affordance.state !== "enabled"}
      open={menuOpen}
      onOpenChange={setMenuOpen}
      state={menu}
      onOpenVoiceSettings={() => (input.onOpenVoiceSettings ?? (() => openCodevalancheVoiceSettings()))()}
    />
  )

  if (invitation.kind === "install") {
    // A microphone, enabled, that answers a question instead of recording.
    // Rendering nothing here was the defect: dictation is free and offline, and
    // an empty corner of the composer is how a user concludes it does not exist.
    return (
      <div className="inline-flex shrink-0 items-center gap-1">
        <SimpleTooltip label={studioT("studio.remaining.setUpDictation")} side="top" sideOffset={hintGap} variant="surface" suppressed={menuOpen}>
        <Button variant="native" size="unstyled"
          type="button"
          data-testid="composer-voice-install"
          onPointerEnter={positionHint} onFocusCapture={positionHint}
          data-voice-action="install"
          data-voice-install-invite={installPromptDismissed ? "false" : "true"}
          aria-label={`${studioT("studio.remaining.setUpDictation")}. ${invitation.reason}`}
          onClick={openInstallDialog}
          className={[
            "relative inline-flex size-[var(--cv-control-md)] shrink-0 items-center justify-center rounded-[var(--cv-radius-control)] border border-transparent transition-colors",
            "bg-transparent text-[var(--codevalanche-neutral-600)] ui-hover-surface",
          ].join(" ")}
        >
          <Mic aria-hidden className="size-[var(--cv-icon)] -translate-x-0.5" />
          <Settings aria-hidden className="absolute bottom-1 right-0.5 size-3 rounded-full bg-[var(--cv-surface)]" />
          <span className="sr-only">{studioT("studio.remaining.setUpDictation")}</span>
        </Button>
        </SimpleTooltip>
        {voiceMenu}
        <CodevalancheComposerVoiceInstallDialog
          open={installDialogOpen}
          onOpenChange={setInstallDialogOpen}
          onDismiss={dismissInstallPrompt}
          cloudOffer={input.cloudOffer ?? null}
        />
      </div>
    )
  }

  // ONE MICROPHONE, EVERY PHASE. The same button, in the same box, starts and
  // stops; while it is on it is filled and pressed, and nothing else in the run
  // bar moves. Where the voice goes is in its tooltip and accessible name in
  // every phase, so the destination is known before a word is spoken.
  const on = phase.kind === "opening" || phase.kind === "recording" || phase.kind === "transcribing"
  const busy = phase.kind === "opening" || phase.kind === "transcribing"
  const withDestination = (label: string) => (destination ? `${label} · ${destination}` : label)
  const dictateLabel = withDestination(studioT("studio.remaining.dictateAMessage"))
  const retryLabel = phase.kind === "refused" && phase.retryable
    ? phase.reason === "permission-denied"
      ? studioT("studio.remaining.requestPermission")
      : studioT("studio.remaining.tryAgain")
    : null
  const title =
    phase.kind === "opening" ? withDestination(studioT("studio.remaining.openingTheMicrophone"))
      : phase.kind === "recording" ? withDestination(studioT("studio.remaining.stopRecordingAndTranscribe"))
        : phase.kind === "transcribing" ? withDestination(studioT("studio.remaining.voiceMode.transcribing"))
          : affordance.disabledReason ?? (retryLabel ? `${retryLabel} · ${dictateLabel}` : dictateLabel)
  const accessibleName =
    phase.kind === "opening" ? studioT("studio.remaining.cancelVoiceRecording")
      : on || affordance.state === "enabled" ? title
        : `${studioT("studio.voice.dictationUnavailable")} ${affordance.disabledReason}`
  // Said once to a screen reader as the phase changes; nothing on screen.
  const status =
    phase.kind === "opening" ? withDestination(studioT("studio.remaining.openingTheMicrophone"))
      : phase.kind === "recording" ? withDestination(studioT("studio.remaining.voiceMode.listening"))
        : phase.kind === "transcribing" ? withDestination(studioT("studio.remaining.voiceMode.transcribing"))
          : ""
  const describedBy = [input.handsFreeNoticeId, phase.kind === "refused" ? refusalId : null]
    .filter(Boolean)
    .join(" ")
  const voiceMode = input.voiceMode ?? null
  const listening = voiceMode ? !voiceMode.paused : on
  const micLabel = voiceMode?.heldByDictation ? studioT("studio.remaining.voiceMode.ui.paused") : voiceMode
    ? studioT(voiceMode.paused ? "studio.voice.mic.turnOn" : "studio.voice.mic.turnOff")
    : awaitingOther ? studioT("studio.voice.recordingUnavailable") : null

  const micTooltip = micLabel ?? (phase.kind === "idle" && destination ? (
    <>
      {studioT("studio.remaining.dictateAMessage")}
      <span className="block text-platform-caption font-normal text-[var(--cv-fg-muted)]">{destination}</span>
    </>
  ) : title)

  const unifiedActivePill = !voiceMode && (phase.kind === "opening" || phase.kind === "recording" || phase.kind === "transcribing")

  return (
    <>
      <div
        ref={recorderRef}
        onLostPointerCapture={(event) => endHold(event.pointerId)}
        className="inline-flex shrink-0 items-center gap-1"
      >
        {unifiedActivePill ? (
          <span
            data-testid="composer-voice-live-pill"
            role="status"
            aria-live="polite"
            className="cv-composer-dictation-controls inline-flex h-[var(--cv-control-md)] shrink-0 items-center gap-2 rounded-full border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] px-3 text-platform-caption text-[var(--cv-fg)]"
          >
            {phase.kind === "opening" ? (
              <>
                <span className="cv-composer-dictation-status inline-flex min-w-0 items-center gap-1">
                  <Spinner size="sm" className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
                  <span data-composer-voice-live-content className="font-medium text-[var(--cv-fg-secondary)]">
                    {withDestination(studioT("studio.remaining.openingTheMicrophone"))}
                  </span>
                </span>
                <Button
                  variant="native"
                  size="unstyled"
                  type="button"
                  data-testid="composer-voice-record"
                  data-voice-phase="opening"
                  data-composer-voice-cancel
                  title={studioT("studio.remaining.cancelVoiceRecording")}
                  aria-label={studioT("studio.remaining.cancelVoiceRecording")}
                  onClick={discardRecording}
                  className="ms-1 inline-flex size-[var(--cv-control-sm)] items-center justify-center rounded-full text-[var(--cv-fg-muted)] ui-hover-surface"
                >
                  <X className="size-[calc(var(--cv-icon)*0.875)]" aria-hidden="true" />
                </Button>
              </>
            ) : phase.kind === "recording" ? (
              <>
                <Button
                  variant="native"
                  size="unstyled"
                  type="button"
                  data-testid="composer-voice-record"
                  data-voice-phase="recording"
                  aria-pressed="true"
                  title={accessibleName}
                  aria-label={accessibleName}
                  onClick={holdToRecord ? undefined : pressMicrophone}
                  {...holdHandlers}
                  className="cv-dictation-stop inline-flex items-center justify-center rounded-full text-[var(--cv-danger)]"
                >
                  <span className="size-[var(--cv-size-recording-stop)] shrink-0 rounded-[var(--cv-radius-recording-stop)] bg-current" aria-hidden="true" />
                </Button>
                <span className="cv-composer-dictation-status inline-flex min-w-0 items-center gap-1">
                  <VoiceLevelBars mood="listening" readLevel={readLevel} count={7} className="shrink-0 text-[var(--cv-voice-user)]" />
                  <span data-composer-voice-live-content className="min-w-0">
                    <span className="font-medium text-[var(--cv-fg)]">{studioT("studio.remaining.voiceMode.listening")}</span>
                    {destination ? <span className="text-[var(--cv-fg-muted)]">{` · ${destination}`}</span> : null}
                  </span>
                </span>
                <Button
                  variant="native"
                  size="unstyled"
                  type="button"
                  data-composer-voice-cancel
                  title={studioT("studio.remaining.cancelVoiceRecording")}
                  aria-label={studioT("studio.remaining.cancelVoiceRecording")}
                  onClick={discardRecording}
                  className="ms-1 inline-flex size-[var(--cv-control-sm)] items-center justify-center rounded-full text-[var(--cv-fg-muted)] ui-hover-surface"
                >
                  <X className="size-[calc(var(--cv-icon)*0.875)]" aria-hidden="true" />
                </Button>
              </>
            ) : (
              <span className="cv-composer-dictation-status inline-flex min-w-0 items-center gap-1">
                <Spinner size="sm" className="size-[var(--cv-icon)] shrink-0 text-[var(--codevalanche-teal)]" />
                <span
                  data-testid="composer-voice-record"
                  data-voice-phase="transcribing"
                  data-composer-voice-live-content
                  className="font-medium text-[var(--cv-fg-secondary)]"
                >
                  {studioT("studio.remaining.voiceMode.transcribing")}
                  {destination ? ` · ${destination}` : ""}
                </span>
              </span>
            )}
          </span>
        ) : !voiceMode && affordance.state !== "enabled" ? voiceMenu : (
          <>
            <SimpleTooltip label={micTooltip} side="top" sideOffset={hintGap} variant="surface" suppressed={menuOpen}>
            <span className="inline-flex shrink-0" data-testid="composer-voice-record-hover"
              onPointerEnter={positionHint} onFocusCapture={positionHint}>
            <Button variant="native" size="unstyled"
              type="button"
              data-testid="composer-voice-record"
              data-voice-phase={voiceMode ? (voiceMode.paused ? "voice-mode-paused" : "voice-mode") : phase.kind}
              data-voice-disabled-reason={affordance.disabledReason ?? undefined}
              data-voice-engine={visibleInput.engine.kind}
              data-voice-destination={resolveCodevalancheVoiceEngineDestination(visibleInput.engine) ?? undefined}
              aria-describedby={describedBy || undefined}
              aria-pressed={listening}
              disabled={voiceMode ? voiceMode.heldByDictation : awaitingOther}
              aria-busy={(!voiceMode && (busy || awaitingOther)) || undefined}
              aria-disabled={(!voiceMode && phase.kind === "transcribing") || undefined}
              aria-label={micLabel ?? accessibleName}
              data-voice-hold={!voiceMode && holdToRecord ? "true" : undefined}
              onClick={voiceMode ? voiceMode.togglePause : holdToRecord ? undefined : pressMicrophone}
              {...(voiceMode ? {} : holdHandlers)}
              className={[
                "inline-flex size-[var(--cv-control-md)] shrink-0 items-center justify-center rounded-[var(--cv-radius-control)] border border-transparent transition-colors",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--cv-border-strong)]",
                voiceMode?.heldByDictation ? "opacity-60" : "",
                listening
                  ? "cv-voice-mic-on bg-[var(--cv-surface-raised)] text-[var(--cv-voice-user)] ui-hover-surface"
                  : "bg-transparent text-[var(--codevalanche-neutral-600)] ui-hover-surface",
              ].join(" ")}
            >
              {voiceMode?.paused || (!voiceMode && awaitingOther) ? <MicOff className="size-[var(--cv-icon)]" /> : !voiceMode && busy ? <Spinner /> : <Mic className="size-[var(--cv-icon)]" />}
            </Button>
            </span>
            </SimpleTooltip>
            {voiceMenu}
          </>
        )}
        <span role="status" aria-live="polite" aria-hidden={unifiedActivePill || undefined} className="sr-only" data-testid="composer-voice-status">
          {status}
        </span>
      </div>
      {phase.kind === "refused" ? (
        <span
          id={refusalId}
          data-testid="composer-voice-refusal"
          role="status"
          aria-live="polite"
          /*
            ONE SHORT LINE beside the microphone, in plain words. BOUNDED: an
            engine writes whatever it likes into this message -- one local
            failure runs to two sentences -- and the row sits beside the model
            controls. The full text stays reachable through `title`; pressing
            the microphone tries again.
          */
          className="cv-dictation-refusal inline-flex min-w-0 max-w-[min(20rem,40vw)] shrink items-center gap-1 text-platform-caption text-[var(--codevalanche-neutral-600)]"
        >
          <span className="min-w-0 truncate" title={phase.message}>{phase.message}</span>
          <Button variant="native" size="unstyled"
            type="button"
            data-testid="composer-voice-dismiss"
            aria-label={studioT("studio.remaining.dismissVoiceRecordingError")}
            onClick={discardRecording}
            className="shrink-0 rounded-[var(--cv-radius-control)] p-1 text-[var(--cv-fg-muted)] ui-hover-surface"
          >
            <X className="size-[var(--cv-icon)]" />
          </Button>
        </span>
      ) : null}
    </>
  )
}
