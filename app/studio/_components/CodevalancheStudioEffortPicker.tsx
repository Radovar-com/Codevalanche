"use client"

import { DialogSurface } from "@/components/ui/dialog"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"

import { useEffect, useRef, useState } from "react"
import { InfinityLoop, Zap } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { EffortFlow } from "@/components/ui/effort-flow"
import { EFFORT_FLOW_LEAD } from "@/components/ui/effort-flow-renderer"
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Range } from "@/components/ui/range"
import { Switch } from "@/components/ui/switch"

import {
  coerceChatModelIntelligence,
  getChatModelIntelligenceLabel,
  type ChatModelIntelligenceLevel,
  type CodevalancheChatModelPolicyOption,
} from "./codevalancheChatModelPolicy"
import { listCodevalancheNativeSpeedTiers, type CodevalancheComposerFastModeAvailability } from "@/lib/ai/codevalancheComposerFastModeCapability"
import type { CodevalancheNativeSpeedTier } from "@/lib/ai/codevalancheNativeSpeedTypes"
import { CODEVALANCHE_COMPOSER_FAST_COMMAND_EVENT } from "./codevalancheStudioNavigationEvents"
import { cn } from "@/lib/utils"
import {
  codevalancheStudioSpeedUsesMore,
  formatCodevalancheStudioReasoningControlLabel,
  formatCodevalancheStudioSpeedDetail,
  formatCodevalancheStudioSpeedEffortLabel,
  formatCodevalancheStudioSpeedName,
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
 *
 * SPEEDS (27 Dec 2026). The speed is one small bolt in the header's end corner,
 * never a list inside the panel. A model that declares one faster speed gets a
 * switch between it and Standard; one that declares several gets a small menu
 * of them all, Standard first. The speeds are the harness's. The bolt is an
 * outline at Standard, filled and tinted at any other speed, and says which
 * one in its name.
 *
 * THE STREAM (23 Dec 2026). The filled part of the rail is a stream that runs
 * into the knob, at EVERY step and not only the top one: slow round bubbles at
 * the first, faster and denser with each step, streaks, threads of light and
 * sparks at the last. Fast speeds it up and adds a discharge; Persistent fills
 * the whole rail. It is decoration (`EffortFlow`): the range input is the control.
 *
 * PERSISTENT is an effort Codex declares (`persistent`), but it is a way of
 * working, not a step after Ultra: it has its own button at the end of the
 * slider, only on a model that declares it. Turning it off goes back to the
 * step the slider was on.
 */

const PERSISTENT_EFFORT = "persistent"
const ULTRA_EFFORT = "ultra"
const CODEVALANCHE_PERSISTENT_TOGGLE_TEST_ID = "codevalanche-persistent-toggle"


const CODEVALANCHE_EFFORT_PICKER_TEST_ID = "codevalanche-effort-picker"
export const CODEVALANCHE_FAST_MODE_TOGGLE_TEST_ID = "codevalanche-fast-mode-toggle"

/** Matches the thumb size the range input is styled with (app/studio-effort.css), in px. */
const EFFORT_THUMB_SIZE_PX = 28
/** Colour stops in app/studio-effort.css; the panel blends between two neighbours. */
const EFFORT_COLOR_STOPS = 5

/**
 * Where a value sits along the rail, in CSS.
 *
 * A native range thumb does NOT travel the full width: its centre runs from
 * half a thumb in to half a thumb from the end, after the lead (the stream
 * shown before the first step). Fill, dots and knob all use that same travel,
 * so they cannot drift from the thumb. Right to left, the CSS mirrors the layer.
 */
function trackOffsetExpression(ratio: number): string {
  const half = EFFORT_THUMB_SIZE_PX / 2
  return `calc(${EFFORT_FLOW_LEAD + half}px + ${ratio} * (100% - ${EFFORT_FLOW_LEAD + EFFORT_THUMB_SIZE_PX}px))`
}

/** Which two colour stops the panel blends, and how much of the second. */
function effortColorPosition(ratio: number): { readonly stop: number; readonly share: number } {
  const position = ratio * (EFFORT_COLOR_STOPS - 1)
  const stop = Math.min(EFFORT_COLOR_STOPS - 2, Math.floor(position))
  return { stop, share: Math.round((position - stop) * 100) }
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
  /** The chosen speed's native value. Left out, an enabled Fast is the primary speed. */
  readonly fastModeValue?: string | null
  /** `value` names the speed when the model declares several. */
  readonly onFastModeChange?: (enabled: boolean, value?: string) => void
}

export function CodevalancheStudioEffortPicker(input: CodevalancheStudioEffortPickerProps) {
  const [open, setOpen] = useState(false)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)

  const fastModeAvailable = input.fastMode?.available === true
  const fastModeEnabled = fastModeAvailable && input.fastModeEnabled === true
  const speedCapability = input.fastMode?.available ? input.fastMode.capability : null
  const speeds = listCodevalancheNativeSpeedTiers(speedCapability)
  const activeSpeed = fastModeEnabled
    ? speeds.find((speed) => speed.value === (input.fastModeValue ?? speedCapability?.parameterValue)) ?? speeds[0] ?? null
    : null
  const activeSpeedName = formatCodevalancheStudioSpeedName(activeSpeed)

  const persistentOffered = input.levels.includes(PERSISTENT_EFFORT)
  const persistentOn = persistentOffered && input.selected === PERSISTENT_EFFORT
  const levels = input.levels.filter((level) => level !== PERSISTENT_EFFORT)
  // The step to go back to when Persistent is turned off.
  const lastStep = useRef<ChatModelIntelligenceLevel | null>(null)
  useEffect(() => {
    if (input.selected && input.selected !== PERSISTENT_EFFORT) lastStep.current = input.selected
  }, [input.selected])

  // The /fast command: on is the primary speed, off is Standard.
  const { onFastModeChange } = input
  useEffect(() => {
    const trigger = triggerRef.current
    if (!trigger || !fastModeAvailable) return
    const change = (event: Event) => onFastModeChange?.((event as CustomEvent<{ enabled: boolean }>).detail.enabled)
    trigger.addEventListener(CODEVALANCHE_COMPOSER_FAST_COMMAND_EVENT, change)
    return () => trigger.removeEventListener(CODEVALANCHE_COMPOSER_FAST_COMMAND_EVENT, change)
  }, [fastModeAvailable, onFastModeChange])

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
  const hasEffortScale = levels.length >= 2
  const selectedIndex = input.selected ? levels.indexOf(input.selected) : -1
  // No level chosen for this model (or a stored one this model does not
  // declare): the harness's own default applies and nothing is sent. Say so,
  // rather than parking the slider on the first step and calling it "Low".
  const noActiveStep = hasEffortScale && selectedIndex < 0
  // A level the model still declares but the control no longer offers (a Codex
  // Max stored before the Codex app's offer) is still what is sent: name it.
  const offScaleLevel = noActiveStep && input.selected && (persistentOn
    || coerceChatModelIntelligence(input.model, input.selected) === input.selected) ? input.selected : null
  const usesHarnessDefault = noActiveStep && !offScaleLevel
  // -1 off the scale: no step is active, so no dot, fill or knob claims one.
  const activeIndex = noActiveStep ? -1 : Math.max(selectedIndex, 0)
  const activeLevel = levels[activeIndex] ?? null
  const label = offScaleLevel
    ? getChatModelIntelligenceLabel(input.model, offScaleLevel)
    : usesHarnessDefault
    ? studioT("studio.core.effortDefault")
    : activeLevel ? getChatModelIntelligenceLabel(input.model, activeLevel) : activeSpeedName
  const isMaxLevel = persistentOn || (hasEffortScale && activeIndex === levels.length - 1)
  const usesMore = persistentOn || (hasEffortScale && input.selected === ULTRA_EFFORT) || codevalancheStudioSpeedUsesMore(activeSpeed)
  const activeRatio = hasEffortScale ? Math.max(activeIndex, 0) / (levels.length - 1) : 0
  const color = effortColorPosition(persistentOn ? 1 : activeRatio)
  // The trigger has to say Fast is on. Otherwise the only evidence of an
  // active native parameter is inside a popover nobody has open.
  const triggerLabel = fastModeEnabled && hasEffortScale
    ? formatCodevalancheStudioSpeedEffortLabel(activeSpeed, label)
    : fastModeEnabled
      ? activeSpeedName
      : label
  const triggerDescription = formatCodevalancheStudioReasoningControlLabel(
    fastModeAvailable ? triggerLabel : label,
    // "Fast mode is on" is true of Fast alone; another speed is already named in the label.
    fastModeAvailable && (!activeSpeed || activeSpeed.value === speedCapability?.parameterValue) ? fastModeEnabled : null,
  )
  // Several speeds say theirs in the bolt's menu; the single one says it here.
  const note = [
    speeds.length === 1 ? formatCodevalancheStudioSpeedDetail(activeSpeed) : "",
    usesMore ? studioT("studio.control.usageFaster") : "",
  ].filter(Boolean).join(" · ")

  function togglePersistent() {
    if (!persistentOn) return input.onSelect(PERSISTENT_EFFORT)
    const back = [lastStep.current, input.model?.defaultReasoningEffort, levels[0]]
      .find((level) => level && levels.includes(level))
    if (back) input.onSelect(back)
  }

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
          data-effort-stop={color.stop}
          data-effort-share={color.share}
          className={cn("cv-effort-panel cv-surface-enter absolute right-0 z-40 max-w-[calc(100vw-var(--cv-space-8))] rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] p-3 shadow-[var(--shadow-lg)]", input.side === "bottom" ? "top-full mt-2" : "bottom-full mb-2", !hasEffortScale && "min-h-10")}
        >
          {/* Header row (Carbon, 25 Nov 2026): Effort and the level on the
              start side, the speed's bolt in the end corner. The bolt
              renders ONLY when the binding is real: a verified harness with a
              native parameter writer, a live-discovered model that declares a
              fast-mode parameter, and a connection to write it through (the
              seven conditions in `resolveCodevalancheComposerFastModeAvailability`),
              so a lit bolt means a parameter will actually be sent. */}
          <div data-testid="codevalanche-effort-picker-header" className="flex items-center justify-between gap-2">
            {hasEffortScale ? (
              <div className="flex min-w-0 flex-wrap items-baseline gap-2">
                <span className="text-platform-caption text-[var(--cv-fg-muted)]">{studioT("studio.core.effort")}</span>
                {/* The level's name wears the stream's colour, so the header and
                    the bar agree at every step. */}
                <span data-default={usesHarnessDefault} className="cv-effort-level text-platform-title font-semibold">
                  {label}
                </span>
              </div>
            ) : (
              <span className="text-platform-caption text-[var(--cv-fg-muted)]">{studioT("studio.core.fastMode")}</span>
            )}
            {speeds.length > 0 ? (
              <SpeedBolt
                speeds={speeds}
                active={activeSpeed}
                disabled={input.disabled === true}
                onChange={(speed) => {
                  if (speed) input.onFastModeChange?.(true, speed.value)
                  else input.onFastModeChange?.(false)
                }}
              />
            ) : null}
          </div>

          {/* Only where there is a scale to draw. With Fast available and a
              one-step contract the popover is the toggle alone. */}
          {hasEffortScale ? (
            <>
          <div className="mt-2 flex items-center gap-2">
          <div className="cv-effort-scale relative h-10 min-w-0 flex-1">
            {/* The track and its stops are decorative; the range input on top of
                them is the real control, so drag, arrow keys, Home/End and
                screen-reader value announcements all come from the platform. */}
            {/* The 28px rail sits in a 40px range overlay, an easy mouse and
                touch target. The fill is CONTINUOUS from the edge to the knob;
                the stream is painted over it. */}
            <div aria-hidden="true" className="cv-effort-rail absolute inset-x-0 top-1/2 -translate-y-1/2 overflow-hidden rounded-full">
              <div
                data-testid="codevalanche-effort-picker-fill"
                data-effort-max={isMaxLevel ? "true" : "false"}
                data-effort-default={usesHarnessDefault ? "true" : "false"}
                data-fast-mode={fastModeEnabled ? "true" : "false"}
                data-endless={persistentOn}
                className={cn("cv-effort-fill codevalanche-effort-glide h-full rounded-full", noActiveStep && !persistentOn ? "opacity-0" : "")}
                style={{ width: trackOffsetExpression(activeRatio) }}
              />
            </div>
            <EffortFlow energy={activeRatio} filled={!noActiveStep} fast={fastModeEnabled} endless={persistentOn} />
            <div aria-hidden="true" className={cn("cv-effort-steps absolute inset-x-0 top-1/2 h-0 -translate-y-1/2", persistentOn ? "opacity-0" : "")}>
              <EffortSteps levels={levels} activeIndex={activeIndex} />
            </div>
            <Range
              min={0}
              max={levels.length - 1}
              step={1}
              value={Math.max(activeIndex, 0)}
              onChange={(event) => {
                const next = levels[Number(event.target.value)]
                if (next && next !== input.selected) input.onSelect(next)
              }}
              // Off the scale the range already rests on the first step, so a
              // click there changes no value and fires no change event.
              onClick={(event) => {
                if (!noActiveStep || Number(event.currentTarget.value) !== 0) return
                const first = levels[0]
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
            {/* It follows the input in the DOM so focus and grab states can
                reach it with a sibling selector. */}
            <div aria-hidden="true" className="cv-effort-knob-layer pointer-events-none absolute inset-0">
            <div
              data-testid="codevalanche-effort-picker-knob"
              style={{
                left: trackOffsetExpression(activeRatio),
                width: `${EFFORT_THUMB_SIZE_PX}px`,
                height: `${EFFORT_THUMB_SIZE_PX}px`,
              }}
              className={cn("codevalanche-effort-knob codevalanche-effort-glide", noActiveStep ? "opacity-0" : "")}
            />
            </div>
          </div>
            {persistentOffered ? (
              <Switch variant="icon"
                type="button"
                checked={persistentOn}
                aria-label={studioT("studio.control.effort.persistent")}
                title={studioT("studio.control.effort.persistent")}
                data-testid={CODEVALANCHE_PERSISTENT_TOGGLE_TEST_ID}
                disabled={input.disabled === true}
                onCheckedChange={togglePersistent}
                className={cn(
                  "cv-effort-switch ui-hover-surface ui-hover-tone inline-flex size-[var(--cv-control-md)] shrink-0 items-center justify-center rounded-full border",
                  "disabled:cursor-not-allowed disabled:opacity-50",
                )}
              >
                <InfinityLoop aria-hidden="true" className="size-[var(--cv-icon)] shrink-0" />
              </Switch>
            ) : null}
          </div>
          <div className="mt-1 flex items-center justify-between text-platform-caption text-[var(--cv-fg-muted)]">
            {/* The note takes the captions' line, so the panel keeps its height
                and the rail never moves under the pointer. */}
            {note ? <EffortNote text={note} /> : (
              <>
                <span>{studioT("studio.core.faster")}</span>
                <span>{studioT("studio.core.smarter")}</span>
              </>
            )}
          </div>
            </>
          ) : null}
          {note && !hasEffortScale ? <div className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]"><EffortNote text={note} /></div> : null}
        </div></DialogSurface>
      ) : null}
    </div>
  )
}

/** The menu's value for Standard, which has no native value of its own. */
const STANDARD_SPEED = ""
const SPEED_BOLT_CLASS = "cv-effort-bolt ui-hover-surface ui-hover-tone inline-flex size-[var(--cv-control-md)] shrink-0 items-center justify-center rounded-full disabled:cursor-not-allowed disabled:opacity-50"

/** The speed: a switch when the model declares one faster speed, a small menu when it declares several. */
function SpeedBolt(input: {
  readonly speeds: readonly CodevalancheNativeSpeedTier[]
  readonly active: CodevalancheNativeSpeedTier | null
  readonly disabled: boolean
  readonly onChange: (speed: CodevalancheNativeSpeedTier | null) => void
}) {
  const fast = input.active !== null
  const icon = <Zap aria-hidden="true" className="size-[var(--cv-icon)] shrink-0" {...(fast ? { fill: "currentColor" } : {})} />
  if (input.speeds.length === 1) {
    return (
      <Switch variant="icon"
        type="button"
        checked={fast}
        aria-label={studioT("studio.core.fastMode")}
        title={studioT("studio.core.fastMode")}
        data-testid={CODEVALANCHE_FAST_MODE_TOGGLE_TEST_ID}
        data-fast={fast}
        disabled={input.disabled}
        onCheckedChange={(enabled) => input.onChange(enabled ? input.speeds[0] ?? null : null)}
        className={SPEED_BOLT_CLASS}
      >
        {icon}
      </Switch>
    )
  }
  const name = `${studioT("studio.control.speed")} · ${formatCodevalancheStudioSpeedName(input.active)}`
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="native" size="unstyled"
          type="button"
          aria-label={name}
          title={name}
          data-testid={CODEVALANCHE_FAST_MODE_TOGGLE_TEST_ID}
          data-fast={fast}
          disabled={input.disabled}
          className={SPEED_BOLT_CLASS}
        >
          {icon}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent presentation="compact" align="end" collisionPadding={12} aria-label={studioT("studio.control.speed")}>
        <DropdownMenuRadioGroup
          value={input.active?.value ?? STANDARD_SPEED}
          onValueChange={(value) => {
            // Radix reports the row already chosen too; choosing it again changes nothing.
            if (value !== (input.active?.value ?? STANDARD_SPEED)) input.onChange(input.speeds.find((speed) => speed.value === value) ?? null)
          }}
        >
          {[null, ...input.speeds].map((speed) => {
            const detail = formatCodevalancheStudioSpeedDetail(speed)
            return (
              <DropdownMenuRadioItem
                key={speed?.value ?? STANDARD_SPEED}
                value={speed?.value ?? STANDARD_SPEED}
                data-testid="codevalanche-speed-option"
                data-speed={speed?.value ?? STANDARD_SPEED}
              >
                <span className="flex min-w-0 flex-col">
                  <span className="font-medium text-[var(--cv-fg)]">{formatCodevalancheStudioSpeedName(speed)}</span>
                  {detail ? <span className="text-[var(--cv-fg-muted)]">{detail}</span> : null}
                </span>
              </DropdownMenuRadioItem>
            )
          })}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function EffortNote(input: { readonly text: string }) {
  return <p data-testid="codevalanche-effort-picker-usage">{input.text}</p>
}

/** One dot for each step of the slider, lit up to the active one. */
function EffortSteps(input: { readonly levels: readonly ChatModelIntelligenceLevel[]; readonly activeIndex: number }) {
  return input.levels.map((level, index) => (
    <span
      key={level}
      data-passed={index <= input.activeIndex}
      style={{ left: trackOffsetExpression(index / (input.levels.length - 1)) }}
      className="cv-effort-step codevalanche-effort-glide absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full"
    />
  ))
}
