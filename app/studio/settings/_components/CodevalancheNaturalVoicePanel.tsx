"use client"

import { codevalancheRouteFetch } from "@/lib/client-runtime/codevalancheRouteRequest"
import { useCallback, useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import {
  translateCodevalancheSettings as settingsT,
} from "@/lib/localization/codevalancheSettingsLocalization.ts"
import {
  CODEVALANCHE_NATURAL_VOICES_CHANGED_EVENT,
  CODEVALANCHE_NATURAL_VOICE_LICENSE_TITLE,
  CODEVALANCHE_NATURAL_VOICE_LICENSE_URL,
  type CodevalancheNaturalVoiceId,
  type CodevalancheNaturalVoiceStatus,
} from "@/lib/codevalanche/voice/codevalancheNaturalVoiceContract.ts"
import { fromCodevalancheVoiceHostVoiceURI } from "@/lib/codevalanche/voice/codevalancheVoiceHostSpeaker.ts"
import { createCodevalancheVoiceWebAudioPlayback } from "@/app/studio/_components/codevalancheVoiceHostPlayback.ts"
import {
  cancelCodevalancheNaturalVoiceInstall,
  describeCodevalancheNaturalVoiceError,
  type CodevalancheNaturalVoiceError,
  getCodevalancheNaturalVoiceStatus,
  installCodevalancheNaturalVoices,
  speakCodevalancheNaturalVoice,
} from "@/app/studio/_components/codevalancheNaturalVoiceClient.ts"

const SAMPLE_TEXT = "Hello. I can read your replies aloud on this computer."
const APPROX_DOWNLOAD_MB = 399

export function CodevalancheNaturalVoicePanel(input: { readonly voiceURI: string | null; readonly rate: number }) {
  const [status, setStatus] = useState<CodevalancheNaturalVoiceStatus | null>(null)
  const [error, setError] = useState<CodevalancheNaturalVoiceError | null>(null)
  const [busy, setBusy] = useState(false)
  const [previewing, setPreviewing] = useState(false)
  const playbackRef = useRef<ReturnType<typeof createCodevalancheVoiceWebAudioPlayback>>(null)
  const previewRef = useRef<AbortController | null>(null)
  const previousStateRef = useRef<string | null>(null)
  const statusReadRef = useRef<AbortController | null>(null)
  const statusGenerationRef = useRef(0)
  const actionInFlightRef = useRef(false)
  const actionControllerRef = useRef<AbortController | null>(null)
  const selectedId = fromCodevalancheVoiceHostVoiceURI(input.voiceURI)
  const naturalId: CodevalancheNaturalVoiceId | null = selectedId === "local:F1" || selectedId === "local:M1" ? selectedId : null

  const load = useCallback(async (signal?: AbortSignal) => {
    if (statusReadRef.current || actionInFlightRef.current) return
    const controller = new AbortController()
    const abort = () => controller.abort()
    signal?.addEventListener("abort", abort, { once: true })
    if (signal?.aborted) abort()
    const generation = statusGenerationRef.current
    statusReadRef.current = controller
    try {
      const next = await getCodevalancheNaturalVoiceStatus({ fetch: codevalancheRouteFetch }, { signal: controller.signal })
      if (controller.signal.aborted || generation !== statusGenerationRef.current) return
      setStatus(next)
      setError(null)
      if (previousStateRef.current !== next.state) {
        previousStateRef.current = next.state
        window.dispatchEvent(new Event(CODEVALANCHE_NATURAL_VOICES_CHANGED_EVENT))
      }
    } catch (failure) {
      if (!controller.signal.aborted && generation === statusGenerationRef.current) {
        setError(describeCodevalancheNaturalVoiceError("status", failure))
      }
    } finally {
      signal?.removeEventListener("abort", abort)
      if (statusReadRef.current === controller) statusReadRef.current = null
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => {
      controller.abort()
      statusReadRef.current?.abort()
      // Cleanup releases admission immediately; a StrictMode setup can run
      // before the canceled read reaches its finally block.
      statusReadRef.current = null
      actionControllerRef.current?.abort()
      previewRef.current?.abort()
      playbackRef.current?.dispose?.()
    }
  }, [load])

  useEffect(() => {
    if (status?.state !== "downloading") return
    // A status read is I/O: the Studio's poll law allows it every 5 s at most.
    // It runs only while a download is in progress and stops with it.
    const timer = window.setInterval(() => { void load() }, 5_000)
    return () => window.clearInterval(timer)
  }, [load, status?.state])

  useEffect(() => {
    previewRef.current?.abort()
    setPreviewing(false)
  }, [input.voiceURI, input.rate, status?.state])

  const act = async (action: "install" | "cancel") => {
    if (actionInFlightRef.current) return
    const controller = new AbortController()
    actionControllerRef.current = controller
    actionInFlightRef.current = true
    statusGenerationRef.current++
    statusReadRef.current?.abort()
    statusReadRef.current = null
    setBusy(true)
    setError(null)
    try {
      const scope = { fetch: codevalancheRouteFetch }
      const next = action === "install"
        ? await installCodevalancheNaturalVoices(scope, { signal: controller.signal })
        : await cancelCodevalancheNaturalVoiceInstall(scope, { signal: controller.signal })
      if (controller.signal.aborted) return
      setStatus(next)
      previousStateRef.current = next.state
      window.dispatchEvent(new Event(CODEVALANCHE_NATURAL_VOICES_CHANGED_EVENT))
    } catch (failure) {
      if (!controller.signal.aborted) setError(describeCodevalancheNaturalVoiceError(action, failure))
    } finally {
      if (actionControllerRef.current === controller) actionControllerRef.current = null
      actionInFlightRef.current = false
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  const preview = async () => {
    previewRef.current?.abort()
    if (previewing) { setPreviewing(false); return }
    if (!naturalId) return
    const controller = new AbortController()
    previewRef.current = controller
    setPreviewing(true)
    setError(null)
    try {
      const wav = await speakCodevalancheNaturalVoice({ fetch: codevalancheRouteFetch }, {
        text: SAMPLE_TEXT, voiceId: naturalId, rate: input.rate, signal: controller.signal,
      })
      if (!playbackRef.current) playbackRef.current = createCodevalancheVoiceWebAudioPlayback(window)
      if (!playbackRef.current) throw new Error("voice_playback_unavailable")
      const handle = await playbackRef.current.play(wav, { signal: controller.signal })
      await handle.done
    } catch (failure) {
      if (!controller.signal.aborted) setError(describeCodevalancheNaturalVoiceError("preview", failure))
    } finally {
      if (previewRef.current === controller) { previewRef.current = null; setPreviewing(false) }
    }
  }

  const totalMB = status?.totalBytes ? Math.ceil(status.totalBytes / 1_000_000) : APPROX_DOWNLOAD_MB
  const percent = status?.totalBytes ? Math.min(100, Math.floor(status.downloadedBytes / status.totalBytes * 100)) : 0
  const title = settingsT("settings.voice.naturalTitle")

  return (
    <section aria-label={title} className="space-y-2 border-t border-[var(--cv-border-subtle)] px-4 py-3">
      <div className="text-platform-caption font-medium text-[var(--cv-fg)]">{title}</div>
      <p className="text-platform-caption text-[var(--cv-fg-muted)]">
        {settingsT("settings.voice.naturalHint")}
      </p>
      <p className="text-platform-caption text-[var(--cv-fg-muted)]">
        {settingsT("settings.localModels.discover.detailsLicense")}{": "}
        <a className="underline underline-offset-2" href={CODEVALANCHE_NATURAL_VOICE_LICENSE_URL} target="_blank" rel="noopener noreferrer">
          {CODEVALANCHE_NATURAL_VOICE_LICENSE_TITLE}
        </a>
      </p>
      {status?.state === "ready" ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-platform-caption text-[var(--cv-success)]">{settingsT("settings.voice.readyWithEngine", { engine: title })}</span>
          {naturalId ? <Button type="button" variant="outline" size="sm" onClick={() => { void preview() }}>
            {previewing ? settingsT("settings.voice.naturalStopPreview") : settingsT("settings.voice.naturalPreview")}
          </Button> : null}
        </div>
      ) : status?.state === "downloading" ? (
        <div className="space-y-2">
          <div className="text-platform-caption">{settingsT("settings.voice.naturalProgress", {
            percent, downloaded: Math.floor(status.downloadedBytes / 1_000_000), total: totalMB,
          })}</div>
          <progress aria-label={title} value={status.downloadedBytes} max={status.totalBytes || 1} className="w-full" />
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => { void act("cancel") }}>{settingsT("common.cancel")}</Button>
        </div>
      ) : error?.operation === "status" ? (
        <Button type="button" variant="outline" size="sm" onClick={() => { void load() }}>{settingsT("common.retry")}</Button>
      ) : !status ? (
        <span role="status" className="text-platform-caption text-[var(--cv-fg-muted)]">{settingsT("common.loading")}</span>
      ) : (
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => { void act("install") }}>
          {status?.state === "failed" ? settingsT("common.retry")
            // An approximate download SIZE, not money: the tilde is joined as a separate
            // string so the cost-surface guard (tilde followed by a dollar sign) stays exact.
            : settingsT("settings.voice.downloadEngineWithSize", { engine: title, size: "~" + String(totalMB) + " MB" })}
        </Button>
      )}
      {status?.error ? <p role="alert" className="text-platform-caption text-[var(--cv-danger)]">{describeCodevalancheNaturalVoiceError("install", status.error).message}</p> : null}
      {error ? <p role="alert" className="text-platform-caption text-[var(--cv-danger)]">{error.displayMessage}</p> : null}
    </section>
  )
}
