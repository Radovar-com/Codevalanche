/**
 * Hands-free stage 4: the speech engines stay loaded while the loop runs. The
 * natural voice unloads after 60 s without speech and pays its load and
 * integrity check again on the next reply, and an agent often thinks longer
 * than that; a warm call every 45 s keeps both engines ready. It loads,
 * never speaks or transcribes, and stops when hands-free stops.
 */
import { useEffect, useRef, useState } from "react"
import { watchCodevalancheVoicePreparing } from "./codevalancheVoicePreparing.ts"
import { requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import {
  CODEVALANCHE_VOICE_TARGET_SAMPLE_RATE, CodevalancheVoiceFrameAssembler, countCodevalancheVoiceFrameSamples,
  encodeCodevalancheVoiceWav, measureCodevalancheVoiceDurationMs,
} from "../../../lib/codevalanche/voice/codevalancheVoiceAudioFrames.ts"

export const CODEVALANCHE_VOICE_MODE_WARM_EVERY_MS = 45_000

// A passing pointer should cost nothing. Share the cooldown across
// composers in this window. One request, no audio output or mic session.
let nextIntent = 0
export function prepareCodevalancheVoiceOnIntent(
  warm: () => void,
  timers: Pick<Window, "setTimeout" | "clearTimeout"> = window,
  now = () => performance.now(),
): () => void {
  const timer = timers.setTimeout(() => {
    const at = now()
    if (at < nextIntent) return
    nextIntent = at + CODEVALANCHE_VOICE_MODE_WARM_EVERY_MS
    warm()
  }, 220)
  return () => timers.clearTimeout(timer)
}

export function keepCodevalancheVoiceModeWarm(
  warm: () => void,
  timers: Pick<typeof globalThis, "setInterval" | "clearInterval"> = globalThis,
): () => void {
  const run = () => { try { warm() } catch { /* warming is best effort */ } }
  run()
  const timer = timers.setInterval(run, CODEVALANCHE_VOICE_MODE_WARM_EVERY_MS)
  return () => timers.clearInterval(timer)
}

/** Keeps the engine warm while voice mode runs, and says whether it is still loading. */
export function useCodevalancheVoicePreparing(warming: boolean, warm: () => unknown): boolean {
  const [engine, setEngine] = useState<"loading" | "ready">("ready")
  const warmRef = useRef(warm)
  useEffect(() => { warmRef.current = warm })
  useEffect(() => {
    if (!warming) return
    const watch = watchCodevalancheVoicePreparing(() => warmRef.current(), preparing => setEngine(preparing ? "loading" : "ready"))
    const stopWarming = keepCodevalancheVoiceModeWarm(watch.warm)
    return () => { stopWarming(); watch.stop() }
  }, [warming])
  return engine === "loading"
}

/**
 * Is this computer's speech engine fast enough to show the words while they
 * are said? Until now the first phrase answered that, so the first phrase
 * always showed the dots. Now one short spoken sample is decoded when
 * hands-free starts, and the first phrase already knows (coordinator, 23 Oct
 * 2026). Real speech, never silence: an engine that skips silence would look
 * falsely fast. Only the engine on this computer is asked (`probeDecode` is
 * absent for a cloud route), so the probe costs nothing; until it answers, the
 * old rule holds and the first phrase shows the dots.
 */
export const CODEVALANCHE_VOICE_DECODER_PROBE_CLIP_URL = "/voice-samples/listen-en.webm"

/** The one rule for "too slow for live words": a decode longer than a second, or than a quarter of the audio. */
export function isCodevalancheVoiceDecodeSlow(elapsedMs: number, durationMs: number, maxDecodeMs: number): boolean {
  return elapsedMs > Math.max(maxDecodeMs, durationMs / 4)
}

export type CodevalancheVoiceProbeClip = { readonly wav: Uint8Array; readonly durationMs: number }

export function probeCodevalancheVoiceDecoder(input: {
  readonly probeDecode: ((clip: CodevalancheVoiceProbeClip & { signal?: AbortSignal }) => Promise<number | null>) | undefined
  readonly loadClip: (signal: AbortSignal) => Promise<CodevalancheVoiceProbeClip | null>
  readonly maxDecodeMs: number
  readonly onVerdict: (slow: boolean) => void
}): () => void {
  const controller = new AbortController()
  const probeDecode = input.probeDecode
  if (probeDecode) void (async () => {
    const clip = await input.loadClip(controller.signal)
    if (!clip || controller.signal.aborted) return
    const elapsedMs = await probeDecode({ ...clip, signal: controller.signal })
    if (elapsedMs !== null && !controller.signal.aborted) input.onVerdict(isCodevalancheVoiceDecodeSlow(elapsedMs, clip.durationMs, input.maxDecodeMs))
  })().catch(() => { /* no verdict: the first phrase decides, as before */ })
  return () => controller.abort()
}

/** The bundled sample, decoded and resampled by the browser to the engine's 16 kHz mono WAV. */
export async function loadCodevalancheVoiceProbeClip(signal: AbortSignal): Promise<CodevalancheVoiceProbeClip | null> {
  if (typeof OfflineAudioContext !== "function") return null
  const response = await requestCodevalancheRoute(CODEVALANCHE_VOICE_DECODER_PROBE_CLIP_URL, { signal })
  if (!response.ok) return null
  const audio = await new OfflineAudioContext(1, 1, CODEVALANCHE_VOICE_TARGET_SAMPLE_RATE).decodeAudioData(await response.arrayBuffer())
  const assembler = new CodevalancheVoiceFrameAssembler()
  const frames = assembler.push(audio.getChannelData(0))
  const last = assembler.flush()
  if (last) frames.push(last)
  return { wav: encodeCodevalancheVoiceWav(frames), durationMs: measureCodevalancheVoiceDurationMs(countCodevalancheVoiceFrameSamples(frames)) }
}
