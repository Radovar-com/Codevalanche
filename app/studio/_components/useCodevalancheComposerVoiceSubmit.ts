"use client"

import { useRef, type RefObject } from "react"
import { finishCodevalancheVoiceRecordingThenSubmit, type CodevalancheVoiceRecordingFinisher } from "./codevalancheComposerVoiceModel.ts"
import type { StudioComposerSubmitPreparation } from "./useCodevalancheStudioComposerSubmitActions"

export function useCodevalancheComposerVoiceSubmit({
  chatInputRef, composerFormRef, dictationOwnerRef, isVoiceRecording, voiceFinishRef,
}: {
  chatInputRef: RefObject<HTMLTextAreaElement | null>
  composerFormRef: RefObject<HTMLFormElement | null>
  dictationOwnerRef: RefObject<{ id: string }>
  isVoiceRecording: boolean
  voiceFinishRef: RefObject<CodevalancheVoiceRecordingFinisher | null>
}): StudioComposerSubmitPreparation {
  const waiting = useRef<{ owner: { id: string }; form: HTMLFormElement | null } | null>(null)
  return {
    readPhase() {
      const current = waiting.current
      if (current?.owner === dictationOwnerRef.current && current.form === composerFormRef.current) return "waiting"
      return isVoiceRecording || voiceFinishRef.current ? "editing" : "ready"
    },
    defer(event, resume) {
      const finish = voiceFinishRef.current
      if (!finish) return false
      event.preventDefault()
      voiceFinishRef.current = null

      const attempt = { owner: dictationOwnerRef.current, form: composerFormRef.current }
      waiting.current = attempt
      const release = () => {
        if (waiting.current === attempt) waiting.current = null
      }
      // A refused or empty transcription leaves the current draft unsent.
      void finishCodevalancheVoiceRecordingThenSubmit(finish, () => {
        window.requestAnimationFrame(() => {
          release()
          const { owner, form } = attempt
          if (dictationOwnerRef.current !== owner || composerFormRef.current !== form || !form?.isConnected) return
          const expected = finish.getCommittedDraft?.()
          if (expected != null && chatInputRef.current?.value !== expected) return
          resume(form)
        })
      }).then(outcome => { if (outcome !== "appended") release() })
      return true
    },
  }
}
