"use client"

import type { ComponentProps, ReactNode } from "react"

import { cn } from "@/lib/utils"
import { PLATFORM_FOCUS_RING_INSET_CLASS } from "@/lib/ui/interaction-styles"
import { CHIP_TRACK_GAP_CLASS, chipFaceClassName } from "./chip-styles"
import { handleSegmentKeyDown } from "./segmented-control"
import { useSlidingIndicator } from "./use-sliding-indicator"

export type TabOption<T extends string> = {
  value: T
  label: ReactNode
  icon?: ReactNode
  /** A small count after the label, e.g. open tasks. */
  count?: number
  id?: string
  controls?: string
  testId?: string
  /** Ref, title and domain metadata stay on the tab, never on its action. */
  buttonProps?: Omit<ComponentProps<"button">, "children" | "role" | "onClick" | "tabIndex" | "aria-selected" | "id" | "aria-controls"> & { [key: `data-${string}`]: unknown }
  /** A sibling action, so a close button never nests inside role=tab. */
  trailingAction?: ReactNode
}

/**
 * Page-level tabs with an underline that slides to the chosen tab. For two to
 * four compact choices inside a toolbar, use SegmentedControl instead.
 * Pane tabs can use the shared chip face while keeping tab semantics.
 * Keyboard: arrows (RTL aware), Home, End; activation follows focus.
 */
export function Tabs<T extends string>({ value, onValueChange, options, ariaLabel, className, testId, appearance = "underline" }: {
  value: T
  onValueChange: (value: T) => void
  options: readonly TabOption<T>[]
  ariaLabel: string
  className?: string
  testId?: string
  appearance?: "underline" | "chip"
}) {
  const chip = appearance === "chip"
  const { trackRef, indicatorRef } = useSlidingIndicator<HTMLDivElement>(value)
  return (
    <div
      ref={trackRef}
      role="tablist"
      aria-label={ariaLabel}
      onKeyDown={event => { if (!event.defaultPrevented) handleSegmentKeyDown(event) }}
      data-slot="tabs"
      data-testid={testId}
      className={cn("relative flex min-w-0 items-center", chip ? CHIP_TRACK_GAP_CLASS : "gap-1 border-b border-[var(--cv-border-subtle)]", className)}
    >
      {chip ? null : <span ref={indicatorRef} aria-hidden="true" className="cv-tabs-indicator" />}
      {options.map(option => {
        const selected = option.value === value
        return (
          <div key={option.value} className={chip ? cn(chipFaceClassName(selected), "min-w-0 shrink-0") : "flex min-w-0 items-center"}>
          <button
            {...option.buttonProps}
            type="button"
            role="tab"
            data-segment=""
            data-indicator-active={selected ? "" : undefined}
            id={option.id}
            aria-controls={option.controls}
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            data-testid={option.testId}
            onClick={() => onValueChange(option.value)}
            className={cn(
              "cv-control relative inline-flex min-w-0 items-center outline-none",
              PLATFORM_FOCUS_RING_INSET_CLASS,
              chip ? "gap-1 self-stretch text-[length:inherit] leading-[inherit] [font-weight:inherit]" : cn(
                "h-[var(--cv-control-md)] gap-2 rounded-t-[var(--cv-radius-control)] px-3 text-platform-label font-medium",
                selected ? "text-[var(--cv-fg)]" : "ui-hover-surface text-[var(--cv-fg-muted)]",
              ),
            )}
          >
            {option.icon}
            <span className="truncate">{option.label}</span>
            {option.count !== undefined ? (
              <span className={cn(
                "rounded-[var(--cv-radius-pill)] px-2 text-platform-caption tabular-nums",
                selected ? "bg-[var(--cv-accent-subtle)] text-[var(--cv-accent)]" : "bg-[var(--cv-surface-raised)] text-[var(--cv-fg-muted)]",
              )}>{option.count}</span>
            ) : null}
          </button>
          {option.trailingAction}
          </div>
        )
      })}
    </div>
  )
}
