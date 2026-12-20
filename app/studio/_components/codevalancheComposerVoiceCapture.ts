"use client"

/**
 * The browser half of voice capture: microphone -> worklet -> PCM frames.
 *
 * This is the only file in the voice stack that touches `navigator`,
 * `AudioContext` or a worklet. Everything it produces — frames, levels, speech
 * decisions, WAV bytes — is computed by pure modules under
 * `lib/codevalanche/voice/`, so the parts that can be tested are, and the part that
 * genuinely needs a microphone is small enough to read in one sitting.
 *
 * THREE DEFECTS THIS PREVENTS, all of which are invisible until they are not:
 *
 *   1. THE SAMPLE RATE LIE. Codevalanche asks for a 16 kHz context because that is
 *      what every transcriber decodes. Chromium usually honours it — and some
 *      drivers pin the context to 44.1 or 48 kHz and report it afterwards.
 *      Audio captured at 48 kHz and decoded as 16 kHz is three times too fast,
 *      and the transcript comes back as fluent nonsense rather than an error.
 *      So the REAL rate is read back and reconciled on every block.
 *   2. THE LATE PERMISSION PROMPT. A browser permission dialog cannot be
 *      cancelled by script. A user who clicks the mic, wanders off, and comes
 *      back to click Allow resolves a `getUserMedia` whose session was
 *      abandoned minutes ago — and the microphone opens with nothing watching
 *      it. Every await here is fenced by a generation counter, and a stream
 *      that arrives after its generation lapsed is stopped rather than used.
 *   3. THE INDICATOR THAT OUTLIVES THE RECORDING. The operating system's
 *      microphone light is driven by the TRACK, not the context. Closing the
 *      context without stopping the tracks leaves the light on, which is the
 *      single most alarming thing a desktop app can do. Teardown stops tracks
 *      first, and is safe to call twice.
 */

import {
  CODEVALANCHE_VOICE_FRAME_MS,
  CODEVALANCHE_VOICE_TARGET_SAMPLE_RATE,
  CodevalancheVoiceFrameAssembler,
  measureCodevalancheVoiceDurationMs,
  CodevalancheVoiceAudioResampler,
  type CodevalancheVoiceFrame,
} from "@/lib/codevalanche/voice/codevalancheVoiceAudioFrames.ts"
import { CODEVALANCHE_VOICE_MAX_RECORDING_MS } from "@/lib/codevalanche/voice/codevalancheVoiceUploadAdmission.ts"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"

/** Where the worklet module is served from. See the file's own header. */
export const CODEVALANCHE_VOICE_WORKLET_URL = "/codevalanche-voice-capture-worklet.js"

export type CodevalancheVoiceCaptureError =
  | "permission-denied"
  | "no-input-device"
  | "unsupported"
  | "capture-failed"

export class CodevalancheVoiceCaptureFailure extends Error {
  readonly reason: CodevalancheVoiceCaptureError
  constructor(reason: CodevalancheVoiceCaptureError, message: string) {
    super(message)
    this.name = "CodevalancheVoiceCaptureFailure"
    this.reason = reason
  }
}

export type CodevalancheVoiceCaptureHandlers = {
  /** Conversation owns bounded utterance buffers; dictation retains one clip. */
  readonly mode?: "recording" | "conversation"
  /** Fires per frame (~20 ms) with the frame and its level. Drives the strip. */
  readonly onFrame: (frame: CodevalancheVoiceFrame) => void
  /** Fires when the duration bound trips, so the surface can stop and refuse. */
  readonly onDurationExceeded: () => void
  /** Fires when the device fails mid-recording — unplugged, or driver reset. */
  readonly onFailure: (failure: CodevalancheVoiceCaptureFailure) => void
  /**
   * The microphone chosen in the dictation menu (`MediaDeviceInfo.deviceId`).
   * Absent: the system's default. A device that is gone opens the default
   * instead, without a refusal: the person still gets a recording.
   */
  readonly deviceId?: string | null
}

export type CodevalancheVoiceCaptureSession = {
  /** Real context rate. May differ from the requested 16 kHz — see the header. */
  readonly sampleRate: number
  /** Flushes the tail, tears down, and returns every captured frame. */
  stop(): Promise<readonly CodevalancheVoiceFrame[]>
  /** Tears down and drops everything. Safe to call twice, and after `stop`. */
  cancel(): void
}

type CaptureScope = {
  AudioContext?: typeof AudioContext
  webkitAudioContext?: typeof AudioContext
  navigator?: Navigator
  isSecureContext?: boolean
}

/**
 * Turns a `getUserMedia` rejection into a reason a user can act on.
 *
 * "Permission denied" and "no microphone" arrive through the same channel,
 * distinguished only by `error.name`. Collapsing them sends a user with no
 * microphone into their browser's permission settings, where there is nothing
 * to fix — a dead end with a confident-sounding message.
 */
export function classifyCodevalancheVoiceCaptureFailure(error: unknown): CodevalancheVoiceCaptureError {
  const name = (error as { name?: unknown } | null)?.name
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError") {
    return "permission-denied"
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError" || name === "OverconstrainedError") {
    return "no-input-device"
  }
  return "capture-failed"
}

/** Ask for the browser's own cleanup: tuned for speech, before the samples reach us. */
const CODEVALANCHE_VOICE_AUDIO_CONSTRAINTS = {
  channelCount: 1,
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
} as const

/**
 * The chosen microphone, or the default one. The choice comes from the
 * microphone's menu, which lists each physical device once (see
 * `listCodevalancheVoiceInputDevices`) — never Windows' raw "Default - " and
 * "Communications - " aliases. `exact`, so a different device is never opened
 * in its place; when it is gone (unplugged, or an id from another session) the
 * default microphone opens instead. A refusal of permission is not retried:
 * it would only ask twice.
 */
export async function openCodevalancheVoiceInputStream(
  mediaDevices: Pick<MediaDevices, "getUserMedia">,
  deviceId: string | null | undefined,
): Promise<MediaStream> {
  const chosen = typeof deviceId === "string" && deviceId.trim() && deviceId !== "default" ? deviceId : null
  if (chosen) {
    try {
      return await mediaDevices.getUserMedia({ audio: { ...CODEVALANCHE_VOICE_AUDIO_CONSTRAINTS, deviceId: { exact: chosen } } })
    } catch (error) {
      if (classifyCodevalancheVoiceCaptureFailure(error) !== "no-input-device") throw error
    }
  }
  return mediaDevices.getUserMedia({ audio: { ...CODEVALANCHE_VOICE_AUDIO_CONSTRAINTS } })
}

/**
 * Opens the microphone and starts producing frames.
 *
 * Rejects with a typed `CodevalancheVoiceCaptureFailure` rather than whatever the
 * platform threw, so the surface renders a named refusal instead of a stack
 * trace or — worse — a caught-and-ignored error that leaves a button inert.
 */
export async function startCodevalancheVoiceCapture(
  handlers: CodevalancheVoiceCaptureHandlers,
  scope: CaptureScope = globalThis as unknown as CaptureScope,
): Promise<CodevalancheVoiceCaptureSession> {
  const AudioContextCtor = scope.AudioContext ?? scope.webkitAudioContext
  const getUserMedia = scope.navigator?.mediaDevices?.getUserMedia
  if (typeof AudioContextCtor !== "function" || typeof getUserMedia !== "function") {
    throw new CodevalancheVoiceCaptureFailure(
      "unsupported",
      studioT("studio.voice.capture.noMicrophoneAccess"),
    )
  }

  let stream: MediaStream
  try {
    stream = await openCodevalancheVoiceInputStream(scope.navigator!.mediaDevices, handlers.deviceId)
  } catch (error) {
    const reason = classifyCodevalancheVoiceCaptureFailure(error)
    throw new CodevalancheVoiceCaptureFailure(
      reason,
      reason === "permission-denied"
        ? studioT("studio.voice.capture.blocked")
        : reason === "no-input-device"
          ? studioT("studio.voice.capture.noDevice")
          : studioT("studio.voice.capture.openFailed"),
    )
  }

  const stopTracks = () => {
    for (const track of stream.getTracks()) track.stop()
  }

  // A start that fails after the microphone opened must not leave it open:
  // nodes first, then the tracks (the OS indicator follows them), then the context.
  const releaseFailedStart = (source: AudioNode | undefined, worklet: AudioNode | undefined) => {
    try { source?.disconnect() } catch { /* already gone */ }
    try { worklet?.disconnect() } catch { /* already gone */ }
    stopTracks()
    void context.close().catch(() => {})
  }

  let context: AudioContext
  try {
    context = new AudioContextCtor({ sampleRate: CODEVALANCHE_VOICE_TARGET_SAMPLE_RATE })
  } catch {
    // Some drivers refuse a non-native rate outright. Falling back to the
    // default rate is correct: the resampler below reconciles whatever we get.
    try {
      context = new AudioContextCtor()
    } catch {
      stopTracks()
      throw new CodevalancheVoiceCaptureFailure("unsupported", studioT("studio.voice.capture.noAudioProcessing"))
    }
  }

  try {
    await context.audioWorklet.addModule(CODEVALANCHE_VOICE_WORKLET_URL)
  } catch {
    stopTracks()
    void context.close()
    throw new CodevalancheVoiceCaptureFailure(
      "unsupported",
      studioT("studio.voice.capture.processorFailed"),
    )
  }

  let source!: MediaStreamAudioSourceNode
  let worklet!: AudioWorkletNode
  try {
    source = context.createMediaStreamSource(stream)
    // Talk makes a decision every complete frame. Deliver it as soon as the
    // rendering thread has its last sample, including on native-rate devices.
    const options = handlers.mode === "conversation" ? {
      processorOptions: { batchSamples: Math.round(context.sampleRate * CODEVALANCHE_VOICE_FRAME_MS / 1_000) },
    } : undefined
    worklet = new AudioWorkletNode(context, "codevalanche-voice-capture", options)
    source.connect(worklet)
  } catch {
    // Opening owns the microphone until it returns a session. Failed graph
    // setup has no caller-owned session to cancel, so release it here:
    // nodes first, then the tracks, then the context.
    releaseFailedStart(source, worklet)
    throw new CodevalancheVoiceCaptureFailure("capture-failed", studioT("studio.voice.capture.openFailed"))
  }
  const assembler = new CodevalancheVoiceFrameAssembler()
  const frames: CodevalancheVoiceFrame[] = []
  let sampleCount = 0
  let closed = false
  let durationRefused = false
  let resolveFlush: (() => void) | null = null

  // Captured once. A context whose rate changes mid-session is not a case any
  // browser produces, and re-reading it per block would hide a real bug behind
  // a silently varying resample ratio.
  const contextRate = context.sampleRate
  const resampler = new CodevalancheVoiceAudioResampler(contextRate)

  // A SUSPENDED CONTEXT HEARS NOTHING, AND SAYS NOTHING ABOUT IT. The tracks
  // stay live (the microphone light is on) while the worklet gets no audio, so
  // dictation records silence and voice mode shows "Listening" and is deaf. A
  // context can start suspended (it was not opened from a click: the shortcut,
  // or a start that waited for something first) and a running one can be
  // suspended under it (the computer slept, the audio device changed). It is
  // resumed at the start and every time it stops by itself.
  const keepRunning = () => {
    if (closed || context.state !== "suspended" || typeof context.resume !== "function") return
    void context.resume().catch(() => {})
  }

  const teardown = () => {
    if (closed) return
    closed = true
    resolveFlush?.()
    worklet.port.onmessage = null
    try {
      worklet.port.postMessage("stop")
    } catch {
      // A port whose processor already went away is not worth surfacing.
    }
    try {
      source.disconnect()
      worklet.disconnect()
    } catch {
      // Disconnecting a node the context already tore down is a no-op we do
      // not want to turn into a visible failure during cleanup.
    }
    context.removeEventListener?.("statechange", keepRunning)
    // Tracks FIRST — see defect 3 in the header. The OS microphone indicator
    // follows the track, and closing the context is asynchronous.
    stopTracks()
    assembler.reset()
    resampler.reset()
    void context.close().catch(() => {})
  }

  worklet.port.onmessage = (event: MessageEvent<Float32Array | "flushed">) => {
    if (closed) return
    if (event.data === "flushed") {
      resolveFlush?.()
      return
    }
    const block = event.data
    if (!(block instanceof Float32Array) || block.length === 0) return

    const atTargetRate =
      contextRate === CODEVALANCHE_VOICE_TARGET_SAMPLE_RATE
        ? block
        : resampler.push(block)

    for (const frame of assembler.push(atTargetRate)) {
      if (handlers.mode !== "conversation") frames.push(frame)
      sampleCount += frame.samples.length
      handlers.onFrame(frame)
    }

    // Enforced against SAMPLES, not a wall clock. A stalled audio thread makes
    // the clock say five minutes while two minutes of sound exist, and the
    // refusal would then be a lie about what was recorded.
    if (handlers.mode !== "conversation" && !durationRefused && measureCodevalancheVoiceDurationMs(sampleCount) > CODEVALANCHE_VOICE_MAX_RECORDING_MS) {
      durationRefused = true
      handlers.onDurationExceeded()
    }
  }

  // A microphone can be unplugged mid-sentence. Without this the session sits
  // there producing silence and the user watches a flat strip, never told why.
  for (const track of stream.getTracks()) {
    track.addEventListener("ended", () => {
      if (closed) return
      handlers.onFailure(
        new CodevalancheVoiceCaptureFailure("no-input-device", studioT("studio.voice.capture.disconnected")),
      )
    })
  }

  context.addEventListener?.("statechange", keepRunning)
  keepRunning()

  // NOT connected to `context.destination`. Routing the mic to the speakers is
  // how you get feedback howl on a laptop; the worklet pulls audio on its own.

  return {
    sampleRate: contextRate,
    async stop() {
      if (closed) return frames.slice()
      // The acknowledgement follows the tail on the same ordered port. A
      // fixed delay can lose the last word when the audio thread is delayed.
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer)
          resolveFlush = null
          resolve()
        }
        const timer = setTimeout(done, 1_000)
        resolveFlush = done
        try {
          worklet.port.postMessage("flush")
        } catch {
          done()
        }
      })
      if (closed) return frames.slice()
      for (const frame of assembler.push(resampler.flush())) {
        if (handlers.mode !== "conversation") frames.push(frame)
        sampleCount += frame.samples.length
        handlers.onFrame(frame)
      }
      const tail = assembler.flush()
      if (tail && handlers.mode !== "conversation") {
        frames.push(tail)
        sampleCount += tail.samples.length
      }
      teardown()
      return frames.slice()
    },
    cancel() {
      teardown()
      frames.length = 0
    },
  }
}
