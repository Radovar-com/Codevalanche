"use client"

/**
 * What the microphone's menu shows and what its rows do (composer-voce,
 * Nov 2026, approved mock-up state 10): the dictation microphone, the
 * dictation language and the agent's voice in voice mode.
 *
 * Every choice is a setting in Settings > Voice, saved through the same
 * compare-and-set patch as the rest of that page, so the menu and the page can
 * never disagree. The row moves at once (an optimistic copy); the copy is
 * dropped when the saved settings come back, or when the save failed.
 *
 * NOTHING HERE RUNS AT BOOT beyond the voice settings read the composer
 * already does: the microphones and the natural voice's status are read when
 * the menu opens, and the microphone list again while it is open and a device
 * is plugged in or out.
 */

import { codevalancheRouteFetch } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { translateCodevalancheStudio as studioT, readCodevalancheStudioFormattingLocale } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { normalizeCodevalancheVoiceLanguageTag } from "@/lib/codevalanche/voice/codevalancheVoiceSpeechSynthesis.ts"
import {
  isCodevalancheNaturalVoiceLanguage,
  type CodevalancheNaturalVoiceLanguage,
} from "@/lib/codevalanche/voice/codevalancheNaturalVoiceContract.ts"
import { toCodevalancheVoiceHostVoiceURI } from "@/lib/codevalanche/voice/codevalancheVoiceHostSpeaker.ts"
import {
  resolveCodevalancheComposerAgentVoice,
  type CodevalancheComposerAgentVoiceId,
} from "@/lib/codevalanche/voice/codevalancheVoiceAgentVoiceChoice.ts"
import { resolveCodevalancheVoiceDictationLanguageChoice } from "@/lib/codevalanche/voice/codevalancheVoiceTranscriptionContract.ts"
import {
  listCodevalancheVoiceInputDevices,
  resolveCodevalancheVoiceActiveInputDeviceId,
  type CodevalancheVoiceInputDeviceList,
} from "@/lib/codevalanche/voice/codevalancheVoiceInputDevices.ts"
import {
  normalizeCodevalancheDesktopVoiceSettings,
  type CodevalancheDesktopVoiceSettings,
} from "@/lib/desktop/voice/codevalancheDesktopVoiceSettings.ts"
import { describeCodevalancheVoiceDictationLanguageOptions } from "./codevalancheVoiceDictationLanguageOptions.ts"
import { saveCodevalancheDesktopVoicePatch, useCodevalancheDesktopVoicePreferences } from "./useCodevalancheDesktopVoicePreferences.ts"
import { getCodevalancheNaturalVoiceStatus, speakCodevalancheNaturalVoice } from "./codevalancheNaturalVoiceClient.ts"
import { createCodevalancheVoiceWebAudioPlayback } from "./codevalancheVoiceHostPlayback.ts"

export type { CodevalancheComposerAgentVoiceId }

export type CodevalancheComposerVoiceMenuState = {
  /** Settings > Voice as the menu shows it, with choices not yet saved applied. */
  readonly voice: CodevalancheDesktopVoiceSettings
  /** `null` until the menu has been opened once. */
  readonly microphones: CodevalancheVoiceInputDeviceList | null
  readonly activeMicrophoneId: string | null
  readonly dictationLanguage: { readonly value: string; readonly label: string; readonly options: readonly { readonly value: string; readonly label: string }[] }
  /** The natural voice is installed and ready; otherwise its rows stay, without "Listen". */
  readonly naturalVoiceReady: boolean
  /** The selected agent voice; `null` voiceURI is the female (default) one. Another system voice selects neither. */
  readonly agentVoice: CodevalancheComposerAgentVoiceId | null
  /** A sample can be spoken in the app's language; otherwise "Listen" is not drawn. */
  readonly canPlaySample: boolean
  readonly playingSample: CodevalancheComposerAgentVoiceId | null
  refresh(): void
  chooseMicrophone(deviceId: string): void
  chooseDictationLanguage(value: string): void
  chooseAgentVoice(id: CodevalancheComposerAgentVoiceId): void
  toggleSample(id: CodevalancheComposerAgentVoiceId): void
}

type MediaDevicesLike = Pick<MediaDevices, "enumerateDevices" | "addEventListener" | "removeEventListener">

function readMediaDevices(): MediaDevicesLike | null {
  if (typeof navigator === "undefined") return null
  const devices = navigator.mediaDevices as MediaDevicesLike | undefined
  return devices && typeof devices.enumerateDevices === "function" ? devices : null
}

/** The app's language, when the natural voice speaks it: the sample is said in it. */
function readSampleLanguage(): CodevalancheNaturalVoiceLanguage | null {
  const language = normalizeCodevalancheVoiceLanguageTag(readCodevalancheStudioFormattingLocale())
  return isCodevalancheNaturalVoiceLanguage(language) ? language : null
}

export function useCodevalancheComposerVoiceMenuState(input: { readonly open: boolean; readonly enabled?: boolean }): CodevalancheComposerVoiceMenuState {
  const saved = useCodevalancheDesktopVoicePreferences(input.enabled)
  const [pending, setPending] = useState<Partial<CodevalancheDesktopVoiceSettings>>({})
  const [microphones, setMicrophones] = useState<CodevalancheVoiceInputDeviceList | null>(null)
  const [naturalVoiceReady, setNaturalVoiceReady] = useState(false)
  const [playingSample, setPlayingSample] = useState<CodevalancheComposerAgentVoiceId | null>(null)
  const sampleRef = useRef<AbortController | null>(null)
  const playbackRef = useRef<ReturnType<typeof createCodevalancheVoiceWebAudioPlayback>>(null)
  const mountedRef = useRef(true)

  // The saved settings came back (from this menu's save or from anywhere
  // else): they are the truth now.
  useEffect(() => { setPending({}) }, [saved])

  const voice = useMemo(
    () => Object.keys(pending).length === 0 ? saved : normalizeCodevalancheDesktopVoiceSettings({ ...saved, ...pending }),
    [pending, saved],
  )

  const readMicrophones = useCallback(() => {
    const devices = readMediaDevices()
    if (!devices) { setMicrophones({ labelsAvailable: false, devices: [] }); return }
    void devices.enumerateDevices().then(
      (entries) => { if (mountedRef.current) setMicrophones(listCodevalancheVoiceInputDevices(entries)) },
      () => { if (mountedRef.current) setMicrophones({ labelsAvailable: false, devices: [] }) },
    )
  }, [])

  const refresh = useCallback(() => {
    readMicrophones()
    if (typeof window === "undefined" || typeof window.fetch !== "function") return
    void getCodevalancheNaturalVoiceStatus({ fetch: codevalancheRouteFetch }).then(
      (status) => { if (mountedRef.current) setNaturalVoiceReady(status.state === "ready") },
      () => { if (mountedRef.current) setNaturalVoiceReady(false) },
    )
  }, [readMicrophones])

  useEffect(() => {
    if (!input.open) return
    refresh()
    const devices = readMediaDevices()
    devices?.addEventListener?.("devicechange", readMicrophones)
    return () => devices?.removeEventListener?.("devicechange", readMicrophones)
  }, [input.open, readMicrophones, refresh])

  const stopSample = useCallback(() => {
    sampleRef.current?.abort()
    sampleRef.current = null
    setPlayingSample(null)
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      sampleRef.current?.abort()
      playbackRef.current?.dispose?.()
    }
  }, [])

  const patch = useCallback((change: Partial<CodevalancheDesktopVoiceSettings>) => {
    setPending((previous) => ({ ...previous, ...change }))
    void saveCodevalancheDesktopVoicePatch(change).catch(() => false).then((ok) => {
      if (ok || !mountedRef.current) return
      setPending((previous) => {
        const next = { ...previous }
        for (const key of Object.keys(change)) delete next[key as keyof typeof next]
        return next
      })
    })
  }, [])

  const toggleSample = useCallback((id: CodevalancheComposerAgentVoiceId) => {
    const wasPlaying = playingSample === id
    stopSample()
    if (wasPlaying) return
    const language = readSampleLanguage()
    if (!language || typeof window === "undefined") return
    const controller = new AbortController()
    sampleRef.current = controller
    setPlayingSample(id)
    void (async () => {
      try {
        const wav = await speakCodevalancheNaturalVoice({ fetch: codevalancheRouteFetch }, {
          text: studioT("studio.voice.menu.sampleSentence"),
          voiceId: id,
          rate: voice.speakingRate,
          language,
          signal: controller.signal,
        })
        if (controller.signal.aborted) return
        if (!playbackRef.current) playbackRef.current = createCodevalancheVoiceWebAudioPlayback(window)
        const handle = await playbackRef.current?.play(wav, { signal: controller.signal })
        await handle?.done
      } catch {
        // A sample that cannot play just ends: the row stays as it was.
        return
      } finally {
        if (sampleRef.current === controller) {
          sampleRef.current = null
          if (mountedRef.current) setPlayingSample(null)
        }
      }
    })()
  }, [playingSample, stopSample, voice.speakingRate])

  // Closing the menu stops a sample still playing.
  useEffect(() => { if (!input.open) stopSample() }, [input.open, stopSample])

  const languageValue = resolveCodevalancheVoiceDictationLanguageChoice(voice.dictationLanguage)
  const languageOptions = describeCodevalancheVoiceDictationLanguageOptions()
  const languageLabel = languageValue === "auto"
    ? studioT("studio.voice.menu.languageAuto")
    : languageOptions.find((option) => option.value === languageValue)?.label ?? languageValue

  return {
    voice,
    microphones,
    activeMicrophoneId: microphones ? resolveCodevalancheVoiceActiveInputDeviceId(microphones, voice.inputDeviceId) : null,
    dictationLanguage: { value: languageValue, label: languageLabel, options: languageOptions },
    naturalVoiceReady,
    agentVoice: resolveCodevalancheComposerAgentVoice(voice.voiceURI),
    canPlaySample: readSampleLanguage() !== null,
    playingSample,
    refresh,
    chooseMicrophone: (deviceId) => patch({ inputDeviceId: deviceId }),
    chooseDictationLanguage: (value) => patch({ dictationLanguage: value, dictationLanguageChosen: true }),
    chooseAgentVoice: (id) => patch({ voiceURI: toCodevalancheVoiceHostVoiceURI(id) }),
    toggleSample,
  }
}
