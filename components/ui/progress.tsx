import * as React from "react"

import { cn } from "@/lib/utils"

export type ProgressTone = "accent" | "success" | "warning" | "danger"

const INK: Record<ProgressTone, string> = {
  accent: "var(--cv-accent)",
  success: "var(--cv-success)",
  warning: "var(--cv-warning)",
  danger: "var(--cv-danger)",
}

function clamp01(value: number) {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0
}

/**
 * A bar for known progress (value 0..1) or, with value null, work whose length
 * is unknown. The fill follows new values on a spring. `label` is the
 * localized name of what is progressing.
 */
type ProgressIndicatorProps = Partial<Record<`data-${string}`, string | number | boolean>> & {
  style?: Pick<React.CSSProperties, "background" | "backgroundColor" | "color" | "opacity">
}

function ProgressBar({ value, tone = "accent", label, size = "md", className, indicatorProps }: {
  value: number | null
  tone?: ProgressTone
  label: string
  size?: "sm" | "md"
  className?: string
  /** Domain metadata and severity ink; geometry, motion and value semantics remain owned here. */
  indicatorProps?: ProgressIndicatorProps
}) {
  const known = value !== null
  const fraction = known ? clamp01(value) : 0
  const metadata = Object.fromEntries(Object.entries(indicatorProps ?? {}).filter(([key]) => key.startsWith("data-") && key !== "data-slot"))
  const ink = indicatorProps?.style
  return (
    <div
      data-slot="progress"
      role="progressbar"
      aria-label={label}
      aria-valuemin={known ? 0 : undefined}
      aria-valuemax={known ? 100 : undefined}
      aria-valuenow={known ? Math.round(fraction * 100) : undefined}
      className={cn("relative w-full overflow-hidden rounded-[var(--cv-radius-pill)] bg-[var(--cv-surface-raised)]", size === "sm" ? "h-1" : "h-1.5", className)}
    >
      <span
        {...metadata}
        data-slot="progress-indicator"
        className={cn("block h-full rounded-[inherit]", known ? "cv-progress-bar-fill" : "cv-progress-indeterminate")}
        style={{ background: ink?.background ?? ink?.backgroundColor ?? INK[tone], color: ink?.color, opacity: ink?.opacity, width: known ? `${fraction * 100}%` : undefined }}
      />
    </div>
  )
}

/**
 * A ring for a share of something (context window used, a quota). Children
 * sit in the middle, usually an AnimatedNumber.
 */
function ProgressRing({ value, tone = "accent", label, size = 56, thickness = 5, className, children }: {
  value: number
  tone?: ProgressTone
  label: string
  size?: number
  thickness?: number
  className?: string
  children?: React.ReactNode
}) {
  const radius = (size - thickness) / 2
  const circumference = 2 * Math.PI * radius
  const fraction = clamp01(value)
  return (
    <div
      data-slot="progress-ring"
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(fraction * 100)}
      className={cn("relative inline-grid shrink-0 place-items-center", className)}
      style={{ width: size, height: size }}
    >
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true" className="-rotate-90">
        <circle cx={size / 2} cy={size / 2} r={radius} fill="none" strokeWidth={thickness} style={{ stroke: "var(--cv-surface-raised)" }} />
        <circle
          className="cv-progress-ring-fill"
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          strokeWidth={thickness}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - fraction)}
          style={{ stroke: INK[tone] }}
        />
      </svg>
      {children ? <span className="absolute inset-0 grid place-items-center">{children}</span> : null}
    </div>
  )
}

export type SegmentedProgressTone = ProgressTone | "neutral" | "info"
export type SegmentedProgressSegment = { id: string; label: string; count: number; tone?: SegmentedProgressTone }
type SegmentedProgressProps = {
  label: string
  total: number
  totalLabel: string
  segments: readonly SegmentedProgressSegment[]
  /** Localize finite and invalid values alike; the original counts are never discarded. */
  formatCount: (count: number) => string
  showLegend?: boolean
  size?: "sm" | "md"
  dir?: "ltr" | "rtl"
  className?: string
}
const SEGMENT_INK: Record<SegmentedProgressTone, string> = { ...INK, neutral: "var(--cv-fg-muted)", info: "var(--cv-info)" }
const nonnegativeCount = (count: number) => Number.isFinite(count) && count > 0 ? count : 0

/** A composition of counts, not a claim that every colored category is completed. */
function SegmentedProgress({ label, total, totalLabel, segments, formatCount, showLegend = true, size = "md", dir, className }: SegmentedProgressProps) {
  const legendId = React.useId()
  const counts = segments.map(segment => nonnegativeCount(segment.count))
  // Scale before summing so even several Number.MAX_VALUE counts stay finite.
  const largest = Math.max(nonnegativeCount(total), ...counts, 1)
  const scaled = counts.map(count => count / largest)
  const denominator = Math.max(nonnegativeCount(total) / largest, scaled.reduce((sum, count) => sum + count, 0), Number.MIN_VALUE)
  return <div data-slot="segmented-progress" role="group" aria-label={label} aria-describedby={legendId} dir={dir} className={cn("grid w-full gap-2", className)}>
    <div data-slot="segmented-progress-track" aria-hidden="true" className={cn("flex w-full overflow-hidden rounded-[var(--cv-radius-pill)] bg-[var(--cv-surface-raised)]", size === "sm" ? "h-1" : "h-1.5")}>
      {segments.map((segment, index) => <span key={segment.id} data-slot="segmented-progress-segment" className="block h-full shrink-0" style={{ width: `${scaled[index]! / denominator * 100}%`, background: SEGMENT_INK[segment.tone ?? "neutral"] }} />)}
    </div>
    <dl id={legendId} className={showLegend ? "flex flex-wrap gap-x-4 gap-y-1 text-platform-caption text-[var(--cv-fg-secondary)]" : "sr-only"}>
      <div className="inline-flex items-center gap-1"><dt>{totalLabel}</dt><dd className="tabular-nums">{formatCount(total)}</dd></div>
      {segments.map(segment => <div key={segment.id} className="inline-flex items-center gap-1"><dt className="inline-flex items-center gap-1"><span aria-hidden="true" className="size-1.5 shrink-0 rounded-[var(--cv-radius-pill)]" style={{ background: SEGMENT_INK[segment.tone ?? "neutral"] }} />{segment.label}</dt><dd className="tabular-nums">{formatCount(segment.count)}</dd></div>)}
    </dl>
  </div>
}

export { ProgressBar, ProgressRing, SegmentedProgress }
