"use client"

/**
 * Voice mode's live pieces (owner-approved composer redesign, 9 Nov 2026,
 * mockup https://claude.ai/artifact/UVJW7Cp9JxcZpLutDcKPMn):
 *
 * - `VoiceGlow`: soft blurred light behind the composer, driven by the real
 *   audio level. The colours come from the theme: the accent while the person
 *   speaks, a second colour derived from the theme's tokens while the agent
 *   speaks, a slow mix of both while it thinks, faint while starting. It fades
 *   out in 0.6 s when voice mode stops.
 * - `VoiceLevelBars`: a few bars that follow the same level.
 * - `VoiceStartButton`: the round button that starts voice mode.
 * - `VoiceLiveControl`: the 92 x 36 control in the send slot while voice mode
 *   runs. "Stop" with live bars; while the person types it becomes, in place
 *   and at exactly the same size, a two-half capsule: live bars (X on hover,
 *   stops voice) and Send.
 *
 * Tooltips are the library's `surface` tooltip, ABOVE their button, like the
 * composer's "+" (owner, 9 Nov 2026: one consistent hover in the composer).
 *
 * Level readers are polled once a frame and written to CSS variables, so the
 * light never re-renders React. Reduced motion holds a still middle level.
 * Every word comes from the caller, already localized. Styles live in
 * app/styles/ui-library.css under `.cv-voice-*`.
 */

import { useEffect, useRef, type ReactNode } from "react"
import { AudioLines, CornerDownLeft, X } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import { SimpleTooltip, TOOLTIP_OFFSET_INSIDE_CARD } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"

export type VoiceLiveMood = "off" | "starting" | "listening" | "thinking" | "speaking" | "typing"

/** A level reader: 0..1-ish RMS, or null when the source cannot say. */
export type VoiceLevelReader = () => number | null

/** RMS of speech sits around 0.02..0.2; this maps it to 0..1. */
export function normalizeVoiceLevel(level: number | null, mood: VoiceLiveMood, timeSeconds: number): number {
  if (mood === "off") return 0
  if (mood === "starting") return 0.15 + 0.1 * Math.sin(timeSeconds * 3)
  if (mood === "thinking" || mood === "typing") return 0.25 + 0.2 * Math.sin(timeSeconds * 1.4)
  if (level === null || !Number.isFinite(level)) {
    // A source that cannot say how loud it is pulses gently rather than freezing.
    return 0.35 + 0.2 * Math.abs(Math.sin(timeSeconds * 4))
  }
  return Math.max(0, Math.min(1, level / 0.2))
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true
}

/**
 * Runs `write(level, time)` once a frame while `mood` is not off. Fast up, slow
 * down: a syllable swells the light at once and lets it settle.
 */
function useVoiceLevelLoop(mood: VoiceLiveMood, readLevel: VoiceLevelReader | null | undefined, write: (level: number, time: number) => void) {
  const readRef = useRef(readLevel ?? null)
  readRef.current = readLevel ?? null
  const writeRef = useRef(write)
  writeRef.current = write
  useEffect(() => {
    if (mood === "off") return
    if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") return
    if (prefersReducedMotion()) { writeRef.current(0.5, 0); return }
    const started = performance.now()
    let smooth = 0
    let frame = window.requestAnimationFrame(function tick(now) {
      const time = (now - started) / 1_000
      const target = normalizeVoiceLevel(readRef.current?.() ?? null, mood, time)
      smooth += (target - smooth) * (target > smooth ? 0.45 : 0.12)
      writeRef.current(smooth, time)
      frame = window.requestAnimationFrame(tick)
    })
    return () => window.cancelAnimationFrame(frame)
  }, [mood])
}

export function VoiceGlow(props: {
  readonly mood: VoiceLiveMood
  readonly readLevel?: VoiceLevelReader | null
  readonly className?: string
}) {
  const ref = useRef<HTMLDivElement>(null)
  useVoiceLevelLoop(props.mood, props.readLevel, (level, time) => {
    const node = ref.current
    if (!node) return
    node.style.setProperty("--cv-voice-lvl", level.toFixed(3))
    // The second blob lags a little, so the light breathes instead of pumping.
    node.style.setProperty("--cv-voice-lvl2", Math.max(0, Math.min(1, level * 0.8 + 0.12 * Math.sin(time * 1.3))).toFixed(3))
  })
  return (
    <div ref={ref} aria-hidden data-testid="voice-glow" data-mood={props.mood} className={cn("cv-voice-glow", props.className)}>
      <i className="cv-voice-glow-blob cv-voice-glow-blob--1" />
      <i className="cv-voice-glow-blob cv-voice-glow-blob--2" />
      <i className="cv-voice-glow-grain" />
    </div>
  )
}

export function VoiceLevelBars(props: {
  readonly mood: VoiceLiveMood
  readonly readLevel?: VoiceLevelReader | null
  readonly count?: number
  readonly className?: string
}) {
  const count = props.count ?? 4
  const ref = useRef<HTMLSpanElement>(null)
  useVoiceLevelLoop(props.mood, props.readLevel, (level, time) => {
    const bars = ref.current?.children
    if (!bars) return
    for (let index = 0; index < bars.length; index += 1) {
      // Each bar a little out of step with its neighbours, all following the level.
      const wobble = 0.65 + 0.35 * Math.abs(Math.sin(time * 6.1 + index * 1.7))
      const height = props.mood === "typing" ? 0.15 + 0.1 * Math.sin(time * 2 + index) : Math.max(0.08, level * wobble)
      ;(bars[index] as HTMLElement).style.setProperty("--cv-voice-bar", height.toFixed(3))
    }
  })
  return (
    <span ref={ref} aria-hidden data-testid="voice-level-bars" className={cn("cv-voice-bars", props.className)}>
      {Array.from({ length: count }, (_, index) => <i key={index} />)}
    </span>
  )
}

/** The round button that starts voice mode; always enabled. */
export function VoiceStartButton(props: {
  readonly unavailable?: string
  readonly label: string
  /** Shown in the tooltip after the label, e.g. "Ctrl+Shift+Space". */
  readonly shortcut?: string | null
  onClick(): void
  readonly testId?: string
  readonly describedBy?: string
  onIntent?(): () => void
}) {
  const leave = useRef<(() => void) | undefined>(undefined)
  const cancel = () => { leave.current?.(); leave.current = undefined }
  const enter = () => { leave.current ??= props.onIntent?.() }
  useEffect(() => cancel, [props.onIntent])
  const tooltip = props.unavailable ?? (props.shortcut ? `${props.label} · ${props.shortcut}` : props.label)
  return (
    <SimpleTooltip label={tooltip} side="top" align={props.unavailable ? "end" : undefined} variant="surface" sideOffset={TOOLTIP_OFFSET_INSIDE_CARD}>
      <Button
        variant="unstyled"
        size="unstyled"
        type="button"
        data-testid={props.testId ?? "voice-start"}
        aria-label={props.label}
        aria-disabled={props.unavailable ? true : undefined}
        aria-keyshortcuts={props.shortcut ?? undefined}
        aria-describedby={props.describedBy}
        onPointerEnter={enter}
        onPointerLeave={cancel}
        onFocus={enter}
        onBlur={cancel}
        onClick={() => { cancel(); if (!props.unavailable) props.onClick() }}
        className={props.unavailable ? "cv-voice-start cursor-default opacity-60" : "cv-voice-start ui-hover-surface"}
      >
        <AudioLines aria-hidden className="size-[var(--cv-icon)]" />
      </Button>
    </SimpleTooltip>
  )
}

export type VoiceLiveControlLabels = {
  /** The pill's visible word: "Stop". */
  readonly stop: string
  /** The pill's full name and tooltip: "Stop voice mode". */
  readonly stopTitle: string
  /** The bars half while typing: "Stop voice". */
  readonly stopVoice: string
  /** Its tooltip: "Stop voice · your text stays". */
  readonly stopVoiceHint: string
  /** The send half. */
  readonly send: string
}

/**
 * The send slot while voice mode runs. Both faces are always mounted in the
 * same 92 x 36 box and cross-fade, so going from "Stop" to the capsule and
 * back never moves the composer by a pixel. The face that is not shown is
 * inert (not focusable, not clickable).
 */
export function VoiceLiveControl(props: {
  /** "stop" with an empty composer; "split" while the person has typed something. */
  readonly face: "stop" | "split"
  readonly mood: VoiceLiveMood
  readonly readLevel?: VoiceLevelReader | null
  readonly labels: VoiceLiveControlLabels
  onStop(): void
  /** Extra props for the send half (it is a form submit button). */
  readonly sendTestId?: string
  readonly className?: string
  /** Optional element after the control (e.g. the run's Stop). */
  readonly after?: ReactNode
}) {
  const split = props.face === "split"
  return (
    <span data-testid="voice-live-control" data-face={props.face} data-mood={props.mood} className={cn("cv-voice-live", props.className)}>
      <span className="cv-voice-live-face" data-shown={!split} inert={split ? true : undefined} aria-hidden={split || undefined}>
        <SimpleTooltip label={props.labels.stopTitle} side="top" variant="surface" sideOffset={TOOLTIP_OFFSET_INSIDE_CARD}>
          <Button
            variant="unstyled"
            size="unstyled"
            type="button"
            data-testid="voice-live-stop"
            aria-label={props.labels.stopTitle}
            onClick={props.onStop}
            className="cv-voice-pill"
          >
            <VoiceLevelBars mood={split ? "off" : props.mood} readLevel={props.readLevel} count={4} />
            <span>{props.labels.stop}</span>
          </Button>
        </SimpleTooltip>
      </span>
      <span className="cv-voice-live-face cv-voice-duo" data-shown={split} inert={split ? undefined : true} aria-hidden={split ? undefined : true}>
        <SimpleTooltip label={props.labels.stopVoiceHint} side="top" variant="surface" sideOffset={TOOLTIP_OFFSET_INSIDE_CARD}>
          <Button
            variant="unstyled"
            size="unstyled"
            type="button"
            data-testid="voice-live-stop-voice"
            aria-label={props.labels.stopVoice}
            onClick={props.onStop}
            className="cv-voice-duo-stop"
          >
            <VoiceLevelBars mood={split ? props.mood : "off"} readLevel={props.readLevel} count={3} />
            <X aria-hidden className="cv-voice-duo-x size-[var(--cv-icon)]" />
          </Button>
        </SimpleTooltip>
        <SimpleTooltip label={props.labels.send} side="top" variant="surface" sideOffset={TOOLTIP_OFFSET_INSIDE_CARD}>
          <Button
            variant="unstyled"
            size="unstyled"
            type="submit"
            data-testid={props.sendTestId ?? "voice-live-send"}
            aria-label={props.labels.send}
            className="cv-voice-duo-send"
          >
            <CornerDownLeft aria-hidden className="size-[var(--cv-icon)]" />
          </Button>
        </SimpleTooltip>
      </span>
      {props.after}
    </span>
  )
}
