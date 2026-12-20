"use client"

import type { ReactNode } from "react"

import { cn } from "@/lib/utils"
import { PLATFORM_FOCUS_RING_CLASS } from "@/lib/ui/interaction-styles"
import { CHIP_TRACK_GAP_CLASS, chipFaceClassName } from "./chip-styles"
import { handleSegmentKeyDown } from "./segmented-control"
import { useSlidingIndicator } from "./use-sliding-indicator"

export type ChipOption<T extends string> = {
  value: T
  label: ReactNode
  icon?: ReactNode
  count?: number
  testId?: string
}

/**
 * Filter chips: one choice from a short list ("All", "Open", "To review",
 * "Done"). The chosen chip's fill slides between chips. A radio group to
 * assistive technology; arrows move and choose (RTL aware).
 */
export function ChipGroup<T extends string>({ value, onValueChange, options, ariaLabel, className }: {
  value: T
  onValueChange: (value: T) => void
  options: readonly ChipOption<T>[]
  ariaLabel: string
  className?: string
}) {
  const { trackRef, indicatorRef } = useSlidingIndicator<HTMLDivElement>(value)
  return (
    <div
      ref={trackRef}
      role="radiogroup"
      aria-label={ariaLabel}
      onKeyDown={handleSegmentKeyDown}
      data-slot="chip-group"
      className={cn("cv-chips relative flex min-w-0 flex-wrap items-center", CHIP_TRACK_GAP_CLASS, className)}
    >
      <span ref={indicatorRef} aria-hidden="true" className="cv-chip-indicator" />
      {options.map(option => {
        const selected = option.value === value
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={selected}
            tabIndex={selected ? 0 : -1}
            data-segment=""
            data-chip=""
            data-indicator-active={selected ? "" : undefined}
            data-testid={option.testId}
            onClick={() => onValueChange(option.value)}
            className={cn(
              chipFaceClassName(selected),
              "cv-control cv-press outline-none",
              PLATFORM_FOCUS_RING_CLASS,
            )}
          >
            {option.icon != null ? <span aria-hidden className="grid size-[var(--cv-icon)] shrink-0 place-items-center [&>svg]:size-[calc(var(--cv-icon)*0.75)]">{option.icon}</span> : null}
            <span className="truncate">{option.label}</span>
            {option.count !== undefined ? <span className="tabular-nums">{option.count}</span> : null}
          </button>
        )
      })}
    </div>
  )
}
