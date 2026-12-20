"use client"

import { createContext, useContext, useLayoutEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { showToast } from "@/components/ui/toast"
import { Volume1, Volume2 } from "@/components/ui/icons"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { normalizeCodevalancheVoiceLanguageTag, type CodevalancheVoiceSpeechOutcome } from "@/lib/codevalanche/voice/codevalancheVoiceSpeechSynthesis.ts"
import { readCodevalancheVoiceBlockMarker } from "@/lib/codevalanche/voice/codevalancheVoiceSpokenReply.ts"
import { createCodevalancheVoiceSpeakerForScope, CODEVALANCHE_VOICE_UNREAD_LANGUAGE } from "./codevalancheVoiceHostPlayback.ts"
import { claimCodevalancheReadAloud, releaseCodevalancheReadAloud, type CodevalancheReadAloudSession } from "./codevalancheVoiceModeOneAtATime.ts"
import type { CodevalancheVoiceModePreferences } from "./codevalancheVoiceModePreferences.ts"
import { prepareCodevalancheReadAloud } from "./codevalancheReadAloudText.ts"
import { projectAssistantMessageBodyForDisplay, resolveAssistantSerializedDocumentLanguage } from "./chatMessageMarkdown.ts"

export const CodevalancheStudioReadAloudPreferences = createContext<Pick<CodevalancheVoiceModePreferences, "voiceURI" | "rate"> | null>(null)

export function CodevalancheStudioReadAloud({
  body, writtenAt, runtimeWrittenTranscript, hasRuntimeGeneratedNormalSuccessReceipt, buttonClass, iconClass,
}: {
  body: string
  writtenAt?: string | null
  runtimeWrittenTranscript?: boolean
  hasRuntimeGeneratedNormalSuccessReceipt?: boolean
  buttonClass: string
  iconClass: string
}) {
  const voice = useContext(CodevalancheStudioReadAloudPreferences)
  const { translator } = useCodevalancheStudioLocalization()
  const t = translator.t
  const current = useRef<CodevalancheReadAloudSession | null>(null)
  const [active, setActive] = useState(false)

  useLayoutEffect(() => () => {
    const session = current.current
    current.current = null
    session?.stop()
  }, [])

  if (!voice) return null

  function toggle() {
    if (!voice) return
    if (current.current) {
      current.current.stop()
      return
    }
    const visible = projectAssistantMessageBodyForDisplay(body, {
      writtenAt, runtimeWrittenTranscript, hasRuntimeGeneratedNormalSuccessReceipt,
    })
    const codeBlock = t("studio.voice.readAloud.codeBlock")
    const sentences = resolveAssistantSerializedDocumentLanguage(visible)
      ? [codeBlock + "."]
      : prepareCodevalancheReadAloud(visible, codeBlock)
    if (!sentences.length) {
      showToast({ kind: "notice", message: t("studio.voice.readAloud.empty") })
      return
    }

    let speaker: ReturnType<typeof createCodevalancheVoiceSpeakerForScope> | null = null
    const outputSession = new AbortController()
    let playing = false
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return
      event.preventDefault()
      session.stop()
    }
    const settle = (outcome?: CodevalancheVoiceSpeechOutcome) => {
      releaseCodevalancheReadAloud(session)
      window.removeEventListener("keydown", escape, true)
      outputSession.abort()
      speaker?.dispose()
      speaker = null
      if (current.current !== session) return
      current.current = null
      setActive(false)
      if (outcome?.kind === "failed") {
        showToast({ kind: "error", message: t(outcome.error === CODEVALANCHE_VOICE_UNREAD_LANGUAGE
          ? "studio.remaining.voiceMode.ui.languageNotSpoken" : "settings.voice.naturalSpeechFailed") })
      }
    }
    const session: CodevalancheReadAloudSession = {
      stop: () => settle(),
      isPlaying: () => playing,
      readOutputReference: () => speaker?.readOutputReference?.() ?? null,
    }
    if (!claimCodevalancheReadAloud(session)) {
      showToast({ kind: "error", message: t("studio.voice.naturalError.busy") })
      return
    }
    current.current = session
    setActive(true)
    window.addEventListener("keydown", escape, true)
    try {
      speaker = createCodevalancheVoiceSpeakerForScope(window, {
        setTimeout: (run, delayMs) => setTimeout(run, delayMs),
        clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      })
      // The existing output session opens the post-volume reference that
      // hands-free listening needs to distinguish this reading from speech.
      speaker.warm?.(outputSession.signal)
      const marker = readCodevalancheVoiceBlockMarker(body)
      const stream = speaker.speakStream?.({
        voiceURI: voice.voiceURI,
        rate: voice.rate,
        languageTag: normalizeCodevalancheVoiceLanguageTag(marker?.language)
          ?? translator.formattingLocale,
        onPlaybackStateChange: (value) => { playing = value },
      })
      if (!stream) {
        settle({ kind: "failed", error: "voice_playback_unavailable" })
        return
      }
      for (const sentence of sentences) stream.append(sentence)
      stream.finish()
      void stream.outcome.then(settle, () => settle({ kind: "failed", error: "voice_playback_unavailable" }))
    } catch {
      settle({ kind: "failed", error: "voice_playback_unavailable" })
    }
  }

  const label = t("studio.voice.readAloud.start")
  const Icon = active ? Volume2 : Volume1
  return <Button
    variant="ghost"
    size="icon-xs"
    type="button"
    onClick={toggle}
    className={active ? "bg-[var(--cv-surface-hover)] text-[var(--cv-fg)]" : buttonClass}
    aria-label={label}
    aria-pressed={active}
    title={active ? t("studio.voice.readAloud.stop") : label}
  >
    <Icon aria-hidden="true" className={iconClass} />
  </Button>
}
