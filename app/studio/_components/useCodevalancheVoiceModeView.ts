"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  CODEVALANCHE_VOICE_CONVERSATION_IDLE_STATE,
  CODEVALANCHE_VOICE_MAX_PENDING_TRANSCRIPTIONS,
  type CodevalancheVoiceConversationState,
} from "../../../lib/codevalanche/voice/codevalancheVoiceConversation.ts"
import { CODEVALANCHE_VOICE_MODE_HANDED_HOLD_MS, type CodevalancheVoiceSubmission } from "./codevalancheVoiceModeContract.ts"

type VoiceModeView = {
  phase: CodevalancheVoiceConversationState["phase"]
  playbackStarted: boolean
  refusal: CodevalancheVoiceConversationState["lastRefusal"]
  partialTranscript: string | null
  ducked: boolean
  cuePlaying: boolean
  hearing: boolean
  transcriptionBacklog: boolean
}

// The reducer also changes on frames that only advance the audio clock.
// Compare the visible values before allocating a snapshot or notifying React.
export function selectVoiceModeView(state: CodevalancheVoiceConversationState, previous?: VoiceModeView): VoiceModeView {
  const { phase, utterance, lastRefusal: refusal } = state
  const playbackStarted = phase === "speaking" && Boolean(state.playbackStarted)
  const partialTranscript = utterance?.liveText ?? utterance?.partialText ?? utterance?.pausePreview ?? null
  const ducked = state.ducked === true
  const cuePlaying = state.cue === "playing"
  const hearing = (utterance?.speechFrames ?? 0) > 0 || phase === "transcribing"
  const transcriptionBacklog = state.pendingTranscriptions >= CODEVALANCHE_VOICE_MAX_PENDING_TRANSCRIPTIONS
  if (previous && phase === previous.phase && playbackStarted === previous.playbackStarted
    && refusal === previous.refusal && partialTranscript === previous.partialTranscript
    && ducked === previous.ducked && cuePlaying === previous.cuePlaying
    && hearing === previous.hearing && transcriptionBacklog === previous.transcriptionBacklog) return previous
  return { phase, playbackStarted, refusal, partialTranscript, ducked, cuePlaying, hearing, transcriptionBacklog }
}

const idle = selectVoiceModeView(CODEVALANCHE_VOICE_CONVERSATION_IDLE_STATE)

export function useCodevalancheVoiceModeView() {
  const [view, setView] = useState(idle)
  const lastView = useRef(idle)
  const publishView = useCallback((state: CodevalancheVoiceConversationState) => {
    const next = selectVoiceModeView(state, lastView.current)
    if (next === lastView.current) return
    lastView.current = next
    setView(next)
  }, [])

  const [submissions, setSubmissions] = useState<readonly CodevalancheVoiceSubmission[]>([])
  const { pendingUtterances, oldestHandoff } = useMemo(() => {
    const pendingUtterances: string[] = []
    let oldestHandoff: number | undefined
    for (const row of submissions) {
      if (row.handedAt === null) pendingUtterances.push(row.text)
      else oldestHandoff ??= row.handedAt
    }
    return { pendingUtterances, oldestHandoff }
  }, [submissions])
  useEffect(() => {
    if (oldestHandoff == null) return
    const timer = setTimeout(() => {
      const cutoff = Math.max(oldestHandoff, Date.now() - CODEVALANCHE_VOICE_MODE_HANDED_HOLD_MS)
      setSubmissions(rows => rows.filter(row => row.handedAt === null || row.handedAt > cutoff))
    }, Math.max(0, oldestHandoff + CODEVALANCHE_VOICE_MODE_HANDED_HOLD_MS - Date.now()))
    return () => clearTimeout(timer)
  }, [oldestHandoff])
  return { view, publishView, submissions, setSubmissions, pendingUtterances }
}
