"use client"

import { DialogSurface } from "@/components/ui/dialog"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"

import { useRef, useState } from "react"
import { Zap } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { Range } from "@/components/ui/range"
import { Switch } from "@/components/ui/switch"

import {
  coerceChatModelIntelligence,
  getChatModelIntelligenceLabel,
  type ChatModelIntelligenceLevel,
  type CodevalancheChatModelPolicyOption,
} from "./codevalancheChatModelPolicy"
import type { CodevalancheComposerFastModeAvailability } from "@/lib/ai/codevalancheComposerFastModeCapability"
import { cn } from "@/lib/utils"
import {
  formatCodevalancheStudioFastEffortLabel,
  formatCodevalancheStudioReasoningControlLabel,
} from "@/lib/localization/codevalancheStudioControlLocalization"

/**
 * Reasoning effort, as its own control beside the model picker.
 *
 * WHY IT LEFT THE MODEL MENU. Effort was a row inside "select a model", so
 * changing how hard the model thinks meant opening a list of models and not
 * picking one — two unrelated decisions behind the same button, and the model
 * trigger had to carry "· Medium" to compensate. They are separate choices and
 * now they are separate buttons.
 *
 * WHY A SLIDER. Effort is ORDERED — the levels run from cheapest/fastest to
 * slowest/most thorough — and a menu of radio rows hides that ordering behind
 * words like "Extra High" whose rank a reader has to infer. A track with the
 * ends named ("Faster" / "Smarter") shows the axis itself, and the dots show
 * both how many steps this model actually offers and where the current one
 * sits. The levels come from the model's own policy, so a model with three
 * steps shows three dots, not six greyed-out ones.
 *
 * WHERE THE BOLT IS. Fast mode is toggled by the bolt INSIDE the popover, and
 * only there. On 2026-09-02 the owner asked for a second bolt in the composer
 * row so a model with a boost looked different from one without; on
 * 2026-09-08 the owner reversed that — two controls for one parameter read as
 * two parameters, and the trigger's own "Fast · Medium" read-out already says
 * the boost is on. The row bolt (`codevalanche-effort-picker-boost`) is gone;
 * `CODEVALANCHE_FAST_MODE_TOGGLE_TEST_ID` is the one toggle.
 */

const CODEVALANCHE_EFFORT_PICKER_TEST_ID = "codevalanche-effort-picker"
export const CODEVALANCHE_FAST_MODE_TOGGLE_TEST_ID = "codevalanche-fast-mode-toggle"

/** Matches the thumb size the range input is styled with, in px. */
const EFFORT_THUMB_SIZE_PX = 20

/**
 * Where a value sits along the track, in CSS.
 *
 * A native range thumb does NOT travel the full width: its centre runs from
 * half a thumb in to half a thumb from the end, so anything drawn at a raw
 * `ratio * 100%` drifts away from the thumb — most visibly at the two ends,
 * where a percentage-positioned fill stops short of a thumb that has already
 * reached the edge. Every layer here (fill width, step dots) is expressed
 * against the same travel, so they cannot disagree.
 */
function trackOffsetExpression(ratio: number): string {
  const half = EFFORT_THUMB_SIZE_PX / 2
  return `calc(${half}px + ${ratio} * (100% - ${EFFORT_THUMB_SIZE_PX}px))`
}

export type CodevalancheStudioEffortPickerProps = {
  /**
   * Ordered, cheapest first. Empty means this model exposes no effort control.
   *
   * Already RECOMPUTED for the current Fast state by the caller: when Fast is
   * on and the harness published a replacement contract, these are the
   * replacement levels, not the base ones.
   */
  readonly levels: readonly ChatModelIntelligenceLevel[]
  readonly selected: ChatModelIntelligenceLevel | null
  /** Names the level in the selected model's own vocabulary (Codex "Light", …). */
  readonly model: CodevalancheChatModelPolicyOption | null
  readonly disabled?: boolean
  readonly side?: "top" | "bottom"
  readonly onSelect: (level: ChatModelIntelligenceLevel) => void
  /**
   * Resolved from the provider + account + model + harness binding. When it is
   * unavailable — which is every binding whose harness declares no native fast
   * parameter — no toggle renders at all. There is deliberately no "Fast mode
   * (unsupported)" row: a disabled control still teaches a user the feature
   * exists for this model, and it does not.
   */
  readonly fastMode?: CodevalancheComposerFastModeAvailability
  readonly fastModeEnabled?: boolean
  readonly onFastModeChange?: (enabled: boolean) => void
}

export function CodevalancheStudioEffortPicker(input: CodevalancheStudioEffortPickerProps) {
  const [open, setOpen] = useState(false)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)

  const fastModeAvailable = input.fastMode?.available === true
  const fastModeEnabled = fastModeAvailable && input.fastModeEnabled === true

  // A model with nothing to choose between renders nothing. An effort control
  // showing one immovable option is a button that lies about being a choice.
  //
  // Fast mode is the one thing that can keep the popover alive on such a
  // model: if the harness declares a native fast parameter, there IS a choice
  // to make, even where the effort scale has collapsed to a single step —
  // which is exactly what some contracts do once Fast is enabled.
  if (input.levels.length < 2 && !fastModeAvailable) return null

  // The scale is only drawn when there is a scale. With Fast available and a
  // single (or empty) effort contract the popover is the Fast toggle alone —
  // a one-dot track would be decoration pretending to be a control.
  const hasEffortScale = input.levels.length >= 2
  const selectedIndex = input.selected ? input.levels.indexOf(input.selected) : -1
  // No level chosen for this model (or a stored one this model does not
  // declare): the harness's own default applies and nothing is sent. Say so,
  // rather than parking the slider on the first step and calling it "Low".
  const noActiveStep = hasEffortScale && selectedIndex < 0
  // A level the model still declares but the control no longer offers (a Codex
  // Max stored before the Codex app's offer) is still what is sent: name it.
  const offScaleLevel = noActiveStep && input.selected &&
    coerceChatModelIntelligence(input.model, input.selected) === input.selected ? input.selected : null
  const usesHarnessDefault = noActiveStep && !offScaleLevel
  // -1 off the scale: no step is active, so no dot, fill or knob claims one.
  const activeIndex = noActiveStep ? -1 : Math.max(selectedIndex, 0)
  const activeLevel = input.levels[activeIndex] ?? null
  const label = offScaleLevel
    ? getChatModelIntelligenceLabel(input.model, offScaleLevel)
    : usesHarnessDefault
    ? studioT("studio.core.effortDefault")
    : activeLevel ? getChatModelIntelligenceLabel(input.model, activeLevel) : studioT("studio.control.fast")
  const isMaxLevel = hasEffortScale && activeIndex === input.levels.length - 1
  const activeRatio = hasEffortScale ? Math.max(activeIndex, 0) / (input.levels.length - 1) : 0
  // The trigger has to say Fast is on. Otherwise the only evidence of an
  // active native parameter is inside a popover nobody has open.
  const triggerLabel = fastModeEnabled && hasEffortScale
    ? formatCodevalancheStudioFastEffortLabel(label)
    : fastModeEnabled
      ? studioT("studio.control.fast")
      : label
  const triggerDescription = formatCodevalancheStudioReasoningControlLabel(
    fastModeAvailable ? triggerLabel : label,
    fastModeAvailable ? fastModeEnabled : null,
  )

  return (
    <div ref={containerRef} className="relative flex items-center gap-1">
      {/* No bolt in the composer row. The 2026-09-02 decision put a second
          Fast toggle here so a model with a boost looked different from one
          without; the owner reversed it on 2026-09-08 — the row is for the
          effort read-out ("Fast · Medium" already says the boost is on), and
          the bolt lives in ONE place, inside the popover below. */}
      <Button variant="native" size="unstyled"
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((previous) => !previous)}
        disabled={input.disabled === true}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={triggerDescription}
        title={triggerDescription}
        data-testid={CODEVALANCHE_EFFORT_PICKER_TEST_ID}
        className="inline-flex h-[var(--cv-control-md)] items-center gap-1 rounded-[var(--cv-radius-control)] bg-transparent px-2 text-platform-caption text-[var(--cv-fg-secondary)] transition ui-hover-surface disabled:cursor-not-allowed disabled:text-[var(--ui-text-placeholder)] aria-expanded:bg-[var(--cv-surface-hover)]"
      >
        <span className={cn("font-medium", isMaxLevel ? "codevalanche-effort-ultra-label" : "text-[var(--cv-fg-muted)]")}>{triggerLabel}</span>
      </Button>

      {open ? (
        <DialogSurface modal={false} onClose={() => setOpen(false)}><div
          aria-label={studioT("studio.core.reasoningEffort")}
          data-testid="codevalanche-effort-picker-panel"
          data-side={input.side ?? "top"}
          className={cn("cv-surface-enter absolute right-0 z-40 w-[calc(var(--cv-u)*224)] max-w-[calc(100vw-var(--cv-space-8))] rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] p-2 shadow-[var(--shadow-lg)]", input.side === "bottom" ? "top-full mt-2" : "bottom-full mb-2", !hasEffortScale && "min-h-10")}
        >
          {/* Header row (Carbon, 25 Nov 2026): Effort and the level on the
              start side, Fast as a labelled pill on the end side. The pill
              renders ONLY when the binding is real: a verified harness with a
              native parameter writer, a live-discovered model that declares a
              fast-mode parameter, and a connection to write it through (the
              seven conditions in `resolveCodevalancheComposerFastModeAvailability`),
              so a lit pill means a parameter will actually be sent. */}
          <div data-testid="codevalanche-effort-picker-header" className="flex items-center justify-between gap-2">
            {hasEffortScale ? (
              <div className="flex min-w-0 flex-wrap items-baseline gap-2">
                <span className="text-platform-caption text-[var(--cv-fg-muted)]">{studioT("studio.core.effort")}</span>
                {/* The level's name takes the brand colour at the top of the scale,
                    so the header and the bar agree about what is special. */}
                <span
                  className={cn(
                    "text-platform-label font-semibold",
                    isMaxLevel ? "text-[var(--cv-accent)]" : "text-[var(--cv-fg)]",
                  )}
                >
                  {label}
                </span>
              </div>
            ) : (
              <span className="text-platform-caption text-[var(--cv-fg-muted)]">{studioT("studio.core.fastMode")}</span>
            )}
            {fastModeAvailable ? (
              <Switch variant="icon"
                type="button"
                checked={fastModeEnabled}
                aria-label={studioT("studio.core.fastMode")}
                title={studioT("studio.core.fastMode")}
                data-testid={CODEVALANCHE_FAST_MODE_TOGGLE_TEST_ID}
                disabled={input.disabled === true}
                onCheckedChange={input.onFastModeChange}
                className={cn(
                  "inline-flex h-[var(--cv-control-sm)] shrink-0 items-center gap-1 rounded-[var(--cv-radius-control)] border px-2 text-platform-caption font-medium transition-colors",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--codevalanche-teal)] focus-visible:ring-inset",
                  "disabled:cursor-not-allowed disabled:opacity-50",
                  fastModeEnabled
                    ? "border-[color-mix(in_srgb,var(--cv-accent)_45%,transparent)] bg-[color-mix(in_srgb,var(--cv-accent)_16%,transparent)] text-[var(--cv-accent)]"
                    : "border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] text-[var(--cv-fg-muted)] ui-hover-surface",
                )}
              >
                <Zap
                  aria-hidden="true"
                  className="size-[var(--cv-icon)] shrink-0"
                  {...(fastModeEnabled ? { fill: "currentColor" } : {})}
                />
                <span>{studioT("studio.control.fast")}</span>
              </Switch>
            ) : null}
          </div>

          {/* Only where there is a scale to draw. With Fast available and a
              one-step contract the popover is the toggle alone. */}
          {hasEffortScale ? (
            <>
          <div className="mt-2 flex items-center justify-between text-platform-caption text-[var(--cv-fg-muted)]">
            <span>{studioT("studio.core.faster")}</span>
            <span>{studioT("studio.core.smarter")}</span>
          </div>

          <div className="relative mt-2 h-10">
            {/* The track and its stops are decorative; the range input on top of
                them is the real control, so drag, arrow keys, Home/End and
                screen-reader value announcements all come from the platform. */}
            {/* A 16px rail stays visually proportional while the 40px range
                overlay provides an easy mouse/touch drag target. */}
            <div aria-hidden="true" className="absolute inset-x-0 top-1/2 h-5 -translate-y-1/2 overflow-hidden rounded-full bg-[var(--cv-surface-raised)]">
              {/*
                The fill is CONTINUOUS: it runs from the left edge to the thumb
                and animates between steps. Dots alone showed which stop was
                selected but not how far along the axis it was, so the control
                read as six unrelated options rather than one scale.
              */}
              <div
                data-testid="codevalanche-effort-picker-fill"
                data-effort-max={isMaxLevel ? "true" : "false"}
                data-effort-default={usesHarnessDefault ? "true" : "false"}
                data-fast-mode={fastModeEnabled ? "true" : "false"}
                className={cn(
                  "codevalanche-effort-glide h-full rounded-full",
                  // The top effort step and an enabled native Fast setting
                  // show particles. Only the real Fast toggle accelerates them.
                  isMaxLevel || fastModeEnabled ? "codevalanche-effort-fill-comet" : "bg-[var(--cv-accent)]",
                  noActiveStep ? "opacity-0" : "",
                )}
                style={{ width: trackOffsetExpression(activeRatio) }}
              />
            </div>
            <div aria-hidden="true" className="absolute inset-x-0 top-1/2 h-0 -translate-y-1/2">
              {input.levels.map((level, index) => (
                <span
                  key={level}
                  style={{ left: trackOffsetExpression(index / (input.levels.length - 1)) }}
                  className={cn(
                    "codevalanche-effort-glide absolute top-1/2 h-1 w-1 -translate-x-1/2 -translate-y-1/2 rounded-full",
                    index <= activeIndex
                      ? "scale-125 bg-[var(--cv-accent-contrast)]/70"
                      : "scale-100 bg-[var(--cv-border-strong)]",
                  )}
                />
              ))}
            </div>
            <Range
              min={0}
              max={input.levels.length - 1}
              step={1}
              value={Math.max(activeIndex, 0)}
              onChange={(event) => {
                const next = input.levels[Number(event.target.value)]
                if (next && next !== input.selected) input.onSelect(next)
              }}
              // Off the scale the range already rests on the first step, so a
              // click there changes no value and fires no change event.
              onClick={(event) => {
                if (!noActiveStep || Number(event.currentTarget.value) !== 0) return
                const first = input.levels[0]
                if (first) input.onSelect(first)
              }}
              aria-label={studioT("studio.core.reasoningEffort")}
              aria-valuetext={label}
              data-testid="codevalanche-effort-picker-slider"
              // The input owns the interaction and paints nothing: its native
              // thumb cannot be animated between steps, so the visible disc is
              // the sibling knob below, positioned by the SAME travel
              // expression as the fill and moving on the same curve.
              className="codevalanche-effort-thumb absolute inset-0 h-full w-full cursor-pointer appearance-none bg-transparent focus-visible:outline-none"
            />
            {/* The knob is the cool object the trail burns behind. At the top
                step it takes a brand halo, which is the same light the comet's
                head is throwing. It follows the input in the DOM so focus and
                grab states can reach it with a sibling selector. */}
            <div
              aria-hidden="true"
              data-testid="codevalanche-effort-picker-knob"
              style={{
                left: trackOffsetExpression(activeRatio),
                width: `${EFFORT_THUMB_SIZE_PX}px`,
                height: `${EFFORT_THUMB_SIZE_PX}px`,
              }}
              className={cn(
                "codevalanche-effort-knob codevalanche-effort-glide pointer-events-none",
                isMaxLevel ? "codevalanche-effort-thumb-lit" : "",
                noActiveStep ? "opacity-0" : "",
              )}
            />
          </div>
            </>
          ) : null}

        </div></DialogSurface>
      ) : null}
    </div>
  )
}
