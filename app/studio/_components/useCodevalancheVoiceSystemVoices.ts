"use client"

import { useEffect, useState } from "react"

import type { CodevalancheVoiceSpeechVoice } from "@/lib/desktop/voice/index.ts"
import { createCodevalancheVoiceSpeakerForScope } from "./codevalancheVoiceHostPlayback.ts"

/**
 * The voices replies can be read in, for the "Voice" choice in Settings > Voice.
 *
 * The SAME speaker voice mode reads replies with, so the list offered in
 * Settings is exactly the list the loop will pick from — never a second
 * opinion about which voices this computer has. The speaker is created only
 * while Settings > Voice is mounted, speaks nothing, and is disposed on
 * unmount; its audio output is created lazily and is never touched here.
 */
export function useCodevalancheVoiceSystemVoices(): readonly CodevalancheVoiceSpeechVoice[] {
  const [voices, setVoices] = useState<readonly CodevalancheVoiceSpeechVoice[]>([])

  useEffect(() => {
    if (typeof window === "undefined") return
    let speaker: ReturnType<typeof createCodevalancheVoiceSpeakerForScope> | null = null
    try {
      speaker = createCodevalancheVoiceSpeakerForScope(window, {
        setTimeout: (run, delayMs) => window.setTimeout(run, delayMs),
        clearTimeout: (handle) => window.clearTimeout(handle as number),
      })
    } catch {
      return
    }
    const current = speaker
    setVoices(current.listVoices())
    const unsubscribe = current.subscribe(() => setVoices(current.listVoices()))
    return () => {
      unsubscribe()
      current.dispose()
    }
  }, [])

  return voices
}
