"use client"

/**
 * Codevalanche Companion — the clock the pet moves to.
 *
 * WHY THIS IS ITS OWN HOOK, INSIDE THE PET. The composer is a text box; a
 * companion that re-rendered its parent eight times a second would be a
 * companion that made typing feel worse. The ticker lives in the pet component
 * and only the pet component, so an animation tick reconciles a `<svg>` of six
 * paths and stops there — the composer's tree above it is never touched.
 *
 * WHY THE STATE IS AN INDEX, NOT A TIMESTAMP. `setFrameIndex` is called only
 * when the DERIVED index actually changed. A 620 ms sleep frame at 60 Hz would
 * otherwise cost 37 renders where one is correct.
 *
 * HIDDEN TABS DO NOTHING. The loop is stopped on `visibilitychange` and
 * restarted with the elapsed clock re-based, so a window that was in the
 * background for ten minutes resumes on the right frame without replaying the
 * frames it missed. Reduced motion never starts the loop at all.
 */

import { useEffect, useRef, useState } from "react"

import {
  selectCompanionFrame,
  type CompanionAnimation,
} from "@/lib/companion/companionPetAnimation"
import type { CompanionSpriteFrame } from "@/lib/companion/companionPetSprites"

export type CodevalancheStudioCompanionTick = {
  readonly frame: CompanionSpriteFrame
  readonly frameIndex: number
}

export function useCodevalancheStudioCompanionTicker(input: {
  readonly animation: CompanionAnimation
  readonly reducedMotion: boolean
  readonly enabled?: boolean
}): CodevalancheStudioCompanionTick {
  const [frameIndex, setFrameIndex] = useState(0)
  const startedAt = useRef(0)
  const animation = input.animation

  useEffect(() => {
    setFrameIndex(0)
    if (input.reducedMotion || input.enabled === false || animation.frames.length <= 1) return
    if (typeof window === "undefined" || typeof window.setTimeout !== "function") return

    let timer = 0
    let stopped = false
    startedAt.current = performance.now()
    const total = animation.frames.length

    const step = () => {
      if (stopped) return
      const elapsed = performance.now() - startedAt.current
      const next = Math.floor(elapsed / animation.frameDurationMs) % total
      // Only when it CHANGED. This is the whole performance story.
      setFrameIndex((current) => (current === next ? current : next))
      const remaining = animation.frameDurationMs - (elapsed % animation.frameDurationMs)
      timer = window.setTimeout(step, Math.max(1, remaining))
    }

    const start = () => {
      if (!stopped || typeof document === "undefined") return
      stopped = false
      setFrameIndex(0)
      startedAt.current = performance.now()
      timer = window.setTimeout(step, animation.frameDurationMs)
    }
    const stop = () => {
      stopped = true
      if (timer) window.clearTimeout(timer)
      timer = 0
    }
    const onVisibility = () => {
      if (typeof document === "undefined") return
      if (document.visibilityState === "hidden") stop()
      else start()
    }
    const onBlur = () => stop()
    const onFocus = () => {
      if (typeof document === "undefined" || document.visibilityState === "hidden") return
      start()
    }

    if (document.visibilityState === "hidden") stopped = true
    else timer = window.setTimeout(step, animation.frameDurationMs)
    document.addEventListener("visibilitychange", onVisibility)
    window.addEventListener("blur", onBlur)
    window.addEventListener("focus", onFocus)
    return () => {
      stop()
      document.removeEventListener("visibilitychange", onVisibility)
      window.removeEventListener("blur", onBlur)
      window.removeEventListener("focus", onFocus)
    }
  }, [animation, input.reducedMotion, input.enabled])

  const frames = animation.frames
  const safeIndex = frames.length === 0 ? 0 : Math.min(frames.length - 1, Math.max(0, frameIndex))
  return {
    frameIndex: input.reducedMotion ? 0 : safeIndex,
    frame: input.reducedMotion
      ? selectCompanionFrame({ animation, elapsedMs: 0, reducedMotion: true })
      : (frames[safeIndex] ?? selectCompanionFrame({ animation, elapsedMs: 0 })),
  }
}
