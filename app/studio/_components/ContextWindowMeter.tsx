"use client"
import { Button } from "@/components/ui/button"
import { SimpleTooltip } from "@/components/ui/tooltip"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"

import { useEffect, useRef, useState } from "react"

import type { CodevalancheAgentStudioContextOccupancy } from "../../../lib/agent/codevalancheAgentStudioProjection"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  deriveAutoCompactProgressPercent,
  deriveAutoCompactThresholdPosition,
  deriveProviderReportedOccupancyPercent,
  formatExactContextTokens,
  selectBoundContextOccupancy,
} from "./contextWindowUsage"
import {
  CONTEXT_POPOVER_BAR_FILL,
  describeContextAutoCompactThreshold,
  formatContextCompactTokens as formatCompactTokens,
} from "./contextWindowPopoverModel"

/** The selected conversation's native context reading; plan limits live in the usage rings. */
export function ContextWindowMeter(input: {
  selectedModelId: string
  selectedModelChoice?: Parameters<typeof selectBoundContextOccupancy>[0]["selectedModelChoice"]
  contextOccupancy?: CodevalancheAgentStudioContextOccupancy | null
  telemetryStatus?: "live" | "completed" | null
  /**
   * RC-5: what THIS computer will actually load for the selected model, known
   * from the engine's own load plan BEFORE any run. Distinct from the model's
   * declared maximum, and distinct again from a provider-reported occupancy —
   * which only exists after a turn. Absent for cloud models.
   */
  effectiveContextWindow?: {
    readonly maxTokens: number | null
    readonly effectiveTokens: number | null
    readonly modelWindowOnly?: true
  } | null
  /** L7: a Coordinator project's window shows its own conversation's reading whatever the composer selects. */
  bindTo?: "selection" | "conversation"
  className?: string
  compaction?: {
    available: boolean
    automatic: "supported" | "unknown"
    onOpen: () => void
    onCompact: () => void
    armed?: boolean
    autoReady?: boolean
    onArm?: () => void
    onEarly?: (signal: AbortSignal) => void
  }
}) {
  const contextOccupancy = selectBoundContextOccupancy({
    contextOccupancy: input.contextOccupancy,
    selectedModelId: input.selectedModelId,
    selectedModelChoice: input.selectedModelChoice,
    bindTo: input.bindTo,
  })
  const occupancyPercent = deriveProviderReportedOccupancyPercent(contextOccupancy)
  // #141: with the harness's own compaction threshold known, the ring fills
  // toward IT (Claude Code compacts a 1M window at ~367k), and the bar marks it.
  const autoCompactProgressPercent = deriveAutoCompactProgressPercent(contextOccupancy)
  const thresholdPosition = deriveAutoCompactThresholdPosition(contextOccupancy)
  const telemetryStatus = contextOccupancy ? input.telemetryStatus ?? "completed" : null
  // The pre-run truth: known from the engine's load plan, so it is shown
  // before the first turn instead of an absent measurement. A provider-reported
  // occupancy always wins once one exists — it is a measurement of this
  // conversation, where the load plan is a property of the machine.
  const plannedEffectiveTokens = Number.isSafeInteger(input.effectiveContextWindow?.effectiveTokens)
    && (input.effectiveContextWindow?.effectiveTokens ?? 0) > 0
    ? input.effectiveContextWindow!.effectiveTokens!
    : null
  const plannedMaxTokens = Number.isSafeInteger(input.effectiveContextWindow?.maxTokens)
    && (input.effectiveContextWindow?.maxTokens ?? 0) > 0
    ? input.effectiveContextWindow!.maxTokens!
    : null
  // W6 item 11: a cloud model has no load plan on this PC, only the window the one resolver names for it
  // (its own, large or small); that is the pre-run number, shown as the window it is.
  const plannedSentence = plannedEffectiveTokens === null
    ? plannedMaxTokens === null || input.effectiveContextWindow?.modelWindowOnly !== true ? null : studioT("studio.context.effectiveWindow", { tokens: formatExactContextTokens(plannedMaxTokens) })
    : plannedMaxTokens !== null && plannedMaxTokens !== plannedEffectiveTokens
      ? studioT("studio.context.effectiveWithMaximum", { tokens: formatExactContextTokens(plannedEffectiveTokens), maximum: formatExactContextTokens(plannedMaxTokens) })
      : studioT("studio.context.effectiveOnPc", { tokens: formatExactContextTokens(plannedEffectiveTokens) })
  // F5: the threshold travels with the reading it was reported with, bound to
  // the same model and account. #141: a learned one says so; without one the
  // row names none (null) rather than "unknown".
  const autoCompactThreshold = describeContextAutoCompactThreshold({
    activeContextTokens: contextOccupancy?.activeContextTokens ?? null,
    autoCompactThresholdTokens: contextOccupancy?.autoCompactThresholdTokens ?? null,
    autoCompactThresholdSource: contextOccupancy?.autoCompactThresholdSource ?? null,
  })
  const label = contextOccupancy
    ? [
        studioT(telemetryStatus === "live" ? "studio.context.retainedLive" : "studio.context.retainedCompleted", { tokens: formatExactContextTokens(contextOccupancy.activeContextTokens) }),
        contextOccupancy.effectiveWindowTokens === null
          ? plannedSentence ?? studioT("studio.context.effectiveUnavailable")
          : studioT("studio.context.effectiveWindow", { tokens: formatExactContextTokens(contextOccupancy.effectiveWindowTokens) }),
        occupancyPercent === null ? null : studioT("studio.context.occupancy", { percent: occupancyPercent }),
        autoCompactThreshold,
      ].filter(Boolean).join(" ")
    : plannedSentence
      ?? studioT("studio.context.telemetryUnavailable")

  const [open, setOpen] = useState(false)
  const compact = input.compaction
  const qualified = input.bindTo !== "conversation" && autoCompactProgressPercent !== null && contextOccupancy?.autoCompactThresholdSource !== "learned"
    && compact?.automatic === "supported" && telemetryStatus === "completed" && !!compact.onArm
  // The ring rounds to one decimal. Only the exact reading may trigger a paid command.
  const threshold = contextOccupancy?.autoCompactThresholdTokens
  const early = qualified && compact?.armed && compact.autoReady && !open
    && contextOccupancy != null && typeof threshold === "number"
    && contextOccupancy.activeContextTokens >= threshold * 0.85 && contextOccupancy.activeContextTokens < threshold
  const fire = useRef(compact?.onEarly)
  fire.current = compact?.onEarly
  useEffect(() => {
    if (!early) return
    const controller = new AbortController()
    const timer = setTimeout(() => fire.current?.(controller.signal), 8000)
    return () => { clearTimeout(timer); controller.abort() }
  }, [early, input.selectedModelId, contextOccupancy?.connectionId, contextOccupancy?.activeContextTokens, contextOccupancy?.autoCompactThresholdTokens])
  const effectivePercent = autoCompactProgressPercent ?? occupancyPercent
  const meterFill = effectivePercent !== null && effectivePercent >= 95
    ? "var(--cv-danger)"
    : effectivePercent !== null && effectivePercent >= 80
      ? "var(--cv-warning)"
      : CONTEXT_POPOVER_BAR_FILL

  return (
    <DropdownMenu open={open} onOpenChange={(nextOpen) => {
      setOpen(nextOpen)
      if (nextOpen) input.compaction?.onOpen()
    }}>
      <SimpleTooltip suppressed={open} side="top" label={autoCompactThreshold
        ? <>{studioT("studio.core.contextWindow")}<br />{autoCompactThreshold}</>
        : studioT("studio.core.contextWindow")}>
      <DropdownMenuTrigger asChild>
        <Button variant="native" size="unstyled"
          type="button"
          className={"relative flex h-8 w-8 items-center justify-center rounded-full text-[var(--codevalanche-neutral-600)] transition-colors ui-hover-surface hover:text-[var(--codevalanche-neutral-900)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--cv-accent)] " + (input.className || "")}
          data-testid="codevalanche-context-window-meter"
          data-occupancy-provenance={contextOccupancy ? "provider_reported" : "unavailable"}
          data-occupancy-status={telemetryStatus ?? "unavailable"}
          aria-label={label}
        >
          <ContextWindowRing occupancyPercent={effectivePercent} fill={meterFill} />
        </Button>
      </DropdownMenuTrigger>
      </SimpleTooltip>
      <DropdownMenuContent align="end" side="top" className="w-80 p-0" data-testid="codevalanche-context-usage-popover">
        <div className="px-4 py-3" data-testid="codevalanche-context-usage-section">
          <div className="flex min-w-0 items-baseline justify-between gap-3 text-platform-caption text-[var(--cv-fg-muted)]">
            <span className="min-w-0 break-words">{studioT("studio.core.contextWindow")}</span>
            <span className="shrink-0 tabular-nums" data-testid="codevalanche-context-usage-ratio">
              {contextOccupancy
                ? contextOccupancy.effectiveWindowTokens === null
                  ? plannedEffectiveTokens === null
                    ? studioT("studio.context.ratioWindowUnknown", { used: formatCompactTokens(contextOccupancy.activeContextTokens) })
                    : studioT("studio.context.effectiveRatio", { used: formatCompactTokens(contextOccupancy.activeContextTokens), window: formatCompactTokens(plannedEffectiveTokens) })
                  : `${formatCompactTokens(contextOccupancy.activeContextTokens)} / ${formatCompactTokens(contextOccupancy.effectiveWindowTokens)}${occupancyPercent === null ? "" : ` (${studioT("studio.context.limit.percent", { percent: Math.round(occupancyPercent) })})`}`
                : plannedEffectiveTokens === null
                  ? studioT("studio.context.noMeasurement")
                  : studioT("studio.context.effectiveShort", { tokens: formatCompactTokens(plannedEffectiveTokens) })}
            </span>
          </div>
          {occupancyPercent !== null ? (
            <ContextUsageBar percent={occupancyPercent} fill={meterFill} testId="codevalanche-context-usage-bar" thresholdPercent={thresholdPosition} />
          ) : (
            <p className="mt-2 text-platform-caption text-[var(--cv-fg-muted)]">
              {studioT(contextOccupancy ? "studio.context.effectiveUnavailable" : "studio.core.fillsFromTheModelSOwnReportAfterItsFirstReplyInThisConversation")}
            </p>
          )}
          {autoCompactThreshold ? <span className="mt-2 block text-platform-caption tabular-nums text-[var(--cv-fg-muted)]" data-testid="codevalanche-native-auto-compaction"
            data-threshold-source={contextOccupancy?.autoCompactThresholdSource === "learned" ? "learned" : "exact"}
            title={contextOccupancy?.autoCompactThresholdSource === "learned" ? studioT("studio.context.autoCompactLearnedHint") : undefined}>{autoCompactThreshold}</span> : null}
          {compact?.armed || (qualified && compact?.autoReady) ? (
            <Button type="button" className="mt-2 h-auto whitespace-normal text-start" size="sm"
              variant="outline" aria-pressed={compact?.armed} data-testid="compact-once" onClick={compact?.onArm}>
              {compact?.armed ? studioT("studio.core.cancel") + " · " : ""}{studioT("studio.context.earlyOnce")}
            </Button>
          ) : null}
          {input.compaction?.available ? (
            <div className="mt-3 flex items-center justify-end border-t border-[var(--cv-border-subtle)] pt-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="codevalanche-context-compact-now"
                onClick={() => {
                  setOpen(false)
                  input.compaction?.onCompact()
                }}
              >
                {studioT("studio.context.compactSession")}
              </Button>
            </div>
          ) : null}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * One thin bar, as in Claude Code's popover. Decorative: the same number is
 * already written beside it, so assistive technology reads the text once.
 */
function ContextUsageBar(input: { percent: number; fill: string; testId?: string; thresholdPercent?: number | null }) {
  return (
    <div className="relative mt-2 h-1 w-full overflow-hidden rounded-full bg-[color-mix(in_srgb,var(--cv-fg-muted)_18%,transparent)]" aria-hidden="true" data-testid={input.testId}>
      <div
        className="h-full rounded-full"
        data-testid="codevalanche-context-usage-bar-fill"
        style={{ width: `${Math.max(0, Math.min(100, input.percent))}%`, background: input.fill }}
      />
      {/* #141: where the harness compacts on its own, on the same scale as the fill. */}
      {typeof input.thresholdPercent === "number" ? (
        <div className="absolute inset-y-0 w-0.5 bg-[var(--cv-fg)]" data-testid="codevalanche-context-usage-threshold"
          style={{ left: `calc(${Math.max(0, Math.min(100, input.thresholdPercent))}% - 1px)` }} />
      ) : null}
    </div>
  )
}

/**
 * The context indicator is a ring that FILLS, not a dial that points.
 *
 * A speedometer reads as speed — an instantaneous rate — and context occupancy
 * is the opposite: a container that fills once and does not come back down on
 * its own. The ring says "how full", which is the only question this control
 * answers, and it stays legible at 16px where a needle does not.
 *
 * The arc starts at twelve o'clock and grows clockwise. With no provider-
 * reported occupancy only the track renders: an empty ring is an honest
 * "unknown", where a partially drawn arc would be a number Codevalanche does not have.
 */
function ContextWindowRing(input: { occupancyPercent: number | null; fill?: string }) {
  const RADIUS = 7.25
  const CIRCUMFERENCE = 2 * Math.PI * RADIUS
  const bounded = input.occupancyPercent === null
    ? null
    : Math.max(0, Math.min(100, input.occupancyPercent))
  return (
    <svg viewBox="0 0 20 20" className="size-[var(--cv-icon)]" aria-hidden="true" focusable="false">
      <circle
        cx="10"
        cy="10"
        r={RADIUS}
        fill="none"
        stroke="currentColor"
        strokeWidth="2.25"
        opacity="0.3"
      />
      {bounded === null ? null : (
        <circle
          data-testid="codevalanche-context-window-meter-fill"
          cx="10"
          cy="10"
          r={RADIUS}
          fill="none"
          stroke={input.fill ?? CONTEXT_POPOVER_BAR_FILL}
          strokeWidth="2.25"
          strokeLinecap="round"
          strokeDasharray={CIRCUMFERENCE}
          strokeDashoffset={CIRCUMFERENCE * (1 - bounded / 100)}
          transform="rotate(-90 10 10)"
          className="transition-[stroke-dashoffset] duration-300"
        />
      )}
    </svg>
  )
}
