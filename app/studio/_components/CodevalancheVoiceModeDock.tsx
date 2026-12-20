"use client"
import { Play } from "@/components/ui/icons"

/**
 * Hands-free voice mode's sphere and its first-start row (owner-approved
 * interface, 23 Oct 2026; mockup https://claude.ai/artifact/2Ls3q1J3rpbujsCrqyMMUq).
 *
 * RETIRED (owner-approved composer redesign, 9 Nov 2026): the dock that stood
 * above the composer while voice mode ran (sphere, phase word, "Turn off
 * microphone"). The light behind the composer, the placeholder and the "Stop"
 * pill in the send slot replaced it (components/ui/voice-live.tsx). Its
 * description is kept below for the history of the decision.
 *
 * THE DOCK sits centred just above the composer, never inside it: a living
 * sphere, what is happening now in a few words ("Listening", "Working",
 * "Speaking") and one button, "Turn off microphone". The sphere IS the
 * microphone indicator, so there is no microphone icon: it swells with the
 * real level (the microphone while listening, the reply's own audio while
 * speaking), breathes while the agent works, ducks while the person talks
 * over the reply and goes grey with the microphone off. The button (and the
 * sphere) turn the microphone off or on only; the agent still speaks.
 *
 * RETIRED HERE (owner, 30 Oct 2026): the hint line under the word ("Talk
 * freely, I send when you stop") and "Pause", which he could not read, and
 * the dock's own working clock, which disagreed with the run's "Worked for"
 * in the chat. The chat's clock is the one clock.
 *
 * THE FIRST-START ROW replaces the dock once, when hands-free starts in a
 * language the natural voice speaks, the natural voice is not installed and
 * the person never chose: download it (the same download as Settings > Voice)
 * or carry on with the Windows voice, remembered in Settings > Voice.
 */

import { useEffect, useRef, useState } from "react"

import { Button } from "@/components/ui/button"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"

export type CodevalancheVoiceSphereMood = "listening" | "thinking" | "speaking" | "ducked" | "paused" | "still"

/**
 * The sphere. `readLevel` is polled once a frame and written straight to a CSS
 * variable, so fifty level readings a second never re-render React. A null
 * reading means "this source cannot say" (a speaker without an analyser): the
 * sphere then pulses gently instead, and only while speaking. Reduced motion
 * keeps it still; the words beside it still change.
 */
export function CodevalancheVoiceSphere(props: {
  readonly size: "row"
  readonly mood: CodevalancheVoiceSphereMood
  readonly readLevel?: (() => number | null) | null
}) {
  const ref = useRef<HTMLSpanElement>(null)
  const readLevelRef = useRef(props.readLevel ?? null)
  readLevelRef.current = props.readLevel ?? null
  const live = Boolean(props.readLevel) && (props.mood === "listening" || props.mood === "speaking")
  const [levelKnown, setLevelKnown] = useState(true)
  useEffect(() => {
    const node = ref.current
    if (!live || !node || typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") return
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return
    let smooth = 0
    let known = true
    let frame = window.requestAnimationFrame(function tick() {
      const level = readLevelRef.current?.() ?? null
      if ((level !== null) !== known) { known = level !== null; setLevelKnown(known) }
      const target = level === null ? 0 : Math.min(1, level / 0.2)
      // Fast up, slow down: a syllable swells it at once and lets it settle.
      smooth += (target - smooth) * (target > smooth ? 0.45 : 0.12)
      node.style.setProperty("--cv-voice-sphere-scale", (1 + smooth * 0.16).toFixed(3))
      frame = window.requestAnimationFrame(tick)
    })
    return () => {
      window.cancelAnimationFrame(frame)
      node.style.removeProperty("--cv-voice-sphere-scale")
    }
  }, [live])
  return (
    <span
      ref={ref}
      aria-hidden
      data-testid="composer-voice-mode-sphere"
      data-mood={props.mood}
      data-level-source={live ? (levelKnown ? "real" : "none") : "none"}
      className={`cv-voice-sphere cv-voice-sphere--${props.size}`}
    >
      <i className="cv-voice-sphere-cloud cv-voice-sphere-cloud--1" />
      <i className="cv-voice-sphere-cloud cv-voice-sphere-cloud--2" />
      <i className="cv-voice-sphere-cloud cv-voice-sphere-cloud--3" />
    </span>
  )
}

/** The shared Button's own colours (accent and outline), at the row's 44 px touch height. */
const ROW_BUTTON_CLASS = "min-h-10 gap-2 rounded-[var(--cv-radius-control)] px-3 text-platform-caption"

/**
 * The once-only offer of the natural voice. Every button acts: "Download" runs
 * the Settings > Voice download and shows its progress on itself, then starts
 * hands-free with the natural voice; "Continue" starts at once with the
 * Windows voice and remembers it. "Listen" is drawn only when a sample exists
 * for the app's language.
 */
export function CodevalancheVoiceModeFirstStart(props: {
  readonly sizeMb: number
  /** 0..100 while downloading, null otherwise. */
  readonly progress: number | null
  readonly failed: string | null
  onListen?: (() => void) | null
  onDownload(): void
  onContinue(): void
}) {
  return (
    <div
      data-testid="composer-voice-mode-first-start"
      className="mx-4 mb-2 flex flex-wrap items-center gap-3 rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] px-4 py-3"
    >
      <CodevalancheVoiceSphere size="row" mood="still" />
      <div className="min-w-0 flex-[1_1_280px]">
        <div className="text-platform-body font-semibold text-[var(--cv-fg)]">{studioT("studio.remaining.voiceMode.ui.firstStartTitle")}</div>
        <div className="text-platform-caption text-[var(--cv-fg-muted)]">{studioT("studio.remaining.voiceMode.ui.firstStartBody")}</div>
        {props.failed ? <div role="alert" className="text-platform-caption text-[var(--cv-danger)]">{props.failed}</div> : null}
      </div>
      <div className="flex flex-wrap gap-2">
        {props.onListen ? (
          <Button variant="outline" type="button" data-testid="composer-voice-mode-first-start-listen" onClick={props.onListen} className={ROW_BUTTON_CLASS}>
            <Play />
            {studioT("studio.remaining.voiceMode.ui.listen")}
          </Button>
        ) : null}
        <Button variant="default" type="button" data-testid="composer-voice-mode-first-start-download"
          aria-busy={props.progress !== null}
          onClick={props.progress === null ? props.onDownload : undefined}
          className={ROW_BUTTON_CLASS}>
          {props.progress === null
            ? studioT("studio.remaining.voiceMode.ui.download", { size: props.sizeMb })
            : studioT("studio.remaining.voiceMode.ui.downloading", { percent: props.progress })}
        </Button>
        <Button variant="outline" type="button" data-testid="composer-voice-mode-first-start-continue" onClick={props.onContinue} className={ROW_BUTTON_CLASS}>
          {studioT("studio.remaining.voiceMode.ui.continueWithoutVoice")}
        </Button>
      </div>
    </div>
  )
}
