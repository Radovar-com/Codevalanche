"use client"

import { useCallback, useEffect, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type RefObject } from "react"

export type CodevalancheComposerVoiceHoldGesture = number | " " | "Enter"

type VoiceHoldPorts = {
  enabled: boolean
  canStart: boolean
  holdingRef: RefObject<CodevalancheComposerVoiceHoldGesture | null>
  phaseKindRef: RefObject<string>
  recorderRef: RefObject<HTMLDivElement | null>
  startRecording: () => Promise<void>
  finishRecording: () => Promise<unknown>
  discardRecording: () => void
}

/** Owns the gesture while the recorder swaps its idle button for the active pill. */
export function useCodevalancheComposerVoiceHold({
  enabled, canStart, holdingRef, phaseKindRef, recorderRef, startRecording, finishRecording, discardRecording,
}: VoiceHoldPorts) {
  const beginHold = useCallback((gesture: CodevalancheComposerVoiceHoldGesture) => {
    if (holdingRef.current !== null || !canStart) return false
    if (phaseKindRef.current !== "idle" && phaseKindRef.current !== "refused") return false
    holdingRef.current = gesture
    void startRecording()
    return true
  }, [canStart, holdingRef, phaseKindRef, startRecording])
  const endHold = useCallback((gesture?: CodevalancheComposerVoiceHoldGesture) => {
    const held = holdingRef.current
    if (held === null || (gesture !== undefined && held !== gesture)) return
    holdingRef.current = null
    if (phaseKindRef.current === "opening") discardRecording()
    else if (phaseKindRef.current === "recording") void finishRecording()
  }, [discardRecording, finishRecording, holdingRef, phaseKindRef])

  // A keyup can target the body after a phase replaces the focused button.
  useEffect(() => {
    if (!enabled) {
      endHold()
      return
    }
    const releasePointer = (event: PointerEvent) => endHold(event.pointerId)
    const releaseKey = (event: KeyboardEvent) => {
      if ((event.key !== " " && event.key !== "Enter") || holdingRef.current !== event.key) return
      event.preventDefault()
      endHold(event.key)
    }
    const releaseOnBlur = () => endHold()
    document.addEventListener("pointerup", releasePointer, true)
    document.addEventListener("pointercancel", releasePointer, true)
    document.addEventListener("keyup", releaseKey, true)
    window.addEventListener("blur", releaseOnBlur)
    return () => {
      document.removeEventListener("pointerup", releasePointer, true)
      document.removeEventListener("pointercancel", releasePointer, true)
      document.removeEventListener("keyup", releaseKey, true)
      window.removeEventListener("blur", releaseOnBlur)
    }
  }, [enabled, endHold, holdingRef])

  const holdHandlers = enabled ? {
    onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (event.button !== 0 || !beginHold(event.pointerId)) return
      event.preventDefault()
      try {
        recorderRef.current?.setPointerCapture?.(event.pointerId)
      } catch (error) {
        // A synthetic or released pointer has no capture. The document still receives its release.
        const pointerUnavailable = error instanceof DOMException && ["NotFoundError", "InvalidStateError"].includes(error.name)
        if (!pointerUnavailable) reportError(new Error("voice_hold_pointer_capture_failed", { cause: error }))
      }
    },
    onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => {
      if (event.key !== " " && event.key !== "Enter") return
      event.preventDefault()
      if (!event.repeat) beginHold(event.key)
    },
  } : null
  return { endHold, holdHandlers }
}
