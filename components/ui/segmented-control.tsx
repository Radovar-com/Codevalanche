"use client"

import type { KeyboardEvent, ReactNode } from "react"
import { cn } from "@/lib/utils"
import { useSlidingIndicator } from "./use-sliding-indicator"

export const SEGMENT_TRACK_CLASS = "cv-segments inline-flex min-w-0 items-center gap-1 rounded-[var(--cv-radius-panel)] bg-[var(--cv-surface-raised)] p-1 shadow-[inset_0_0_0_1px_var(--cv-border-subtle)]"
const SEGMENT_ITEM_CLASS = "cv-segment-item cv-control relative inline-flex min-w-0 h-[var(--cv-control-sm)] items-center justify-center gap-1 rounded-[var(--cv-radius-control)] px-3 text-platform-caption font-medium outline-none focus-visible:ring-2 focus-visible:ring-[var(--codevalanche-teal)]/50 disabled:cursor-not-allowed disabled:opacity-50"
export function segmentItemClassName(active: boolean) {
  return cn(SEGMENT_ITEM_CLASS, active
    ? "bg-[var(--cv-surface)] text-[var(--cv-fg)] shadow-sm"
    : "ui-hover-surface text-[var(--cv-fg-muted)]")
}

export function handleSegmentKeyDown(event: KeyboardEvent<HTMLElement>) {
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key) || event.altKey || event.ctrlKey || event.metaKey) return
  const vertical = event.key === 'ArrowUp' || event.key === 'ArrowDown'
  if (vertical && event.currentTarget.getAttribute('role') !== 'radiogroup') return
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[data-segment]:not(:disabled)'))
  const current = items.indexOf(event.target as HTMLButtonElement)
  if (current < 0 || !items.length) return
  const rtl = getComputedStyle(event.currentTarget).direction === "rtl"
  const forward = vertical ? event.key === 'ArrowDown' : (event.key === "ArrowRight") !== rtl
  const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (current + (forward ? 1 : -1) + items.length) % items.length
  event.preventDefault()
  items[next].focus()
  items[next].click()
}

export type SegmentOption<T extends string> = {
  value: T
  label: ReactNode
  ariaLabel?: string
  icon?: ReactNode
  trailing?: ReactNode
  disabled?: boolean
  testId?: string
  id?: string
  controls?: string
  title?: string
}

/**
 * Small mutually exclusive choices, or tabs. One shared highlight slides to the
 * chosen item (see useSlidingIndicator); before it has measured, and with
 * reduced motion, the chosen item simply shows its own background.
 * `phoneSize="roomy"` keeps the items finger-sized on phone widths (44px, 16px
 * text) and lets the track wrap there, so no label is cut.
 */
export function SegmentedControl<T extends string>({ value, onValueChange, options, ariaLabel, role = "group", className, phoneSize, appearance }: {
  value: T
  onValueChange: (value: T) => void
  options: readonly SegmentOption<T>[]
  ariaLabel: string
  role?: "group" | "tablist" | "radiogroup"
  className?: string
  phoneSize?: "roomy"
  appearance?: "raised"
}) {
  const focusOption = options.find(option => option.value === value && !option.disabled)
    ?? options.find(option => !option.disabled)
  const { trackRef, indicatorRef } = useSlidingIndicator<HTMLDivElement>(value)
  return (
    <div ref={trackRef} role={role} aria-label={ariaLabel} onKeyDown={handleSegmentKeyDown} data-phone={phoneSize} data-appearance={appearance} className={cn(SEGMENT_TRACK_CLASS, "relative", className)}>
      <span ref={indicatorRef} aria-hidden="true" data-slot="segment-indicator" className="cv-segment-indicator" />
      {options.map(option => (
        <button key={option.value} type="button" data-segment="" data-indicator-active={option.value === value ? "" : undefined} data-testid={option.testId} id={option.id} aria-controls={option.controls} title={option.title}
          role={role === "tablist" ? "tab" : role === "radiogroup" ? "radio" : undefined}
          aria-label={option.ariaLabel}
          aria-selected={role === "tablist" ? option.value === value : undefined}
          aria-pressed={role === "group" ? option.value === value : undefined}
          aria-checked={role === "radiogroup" ? option.value === value : undefined}
          tabIndex={role === "group" ? undefined : option === focusOption ? 0 : -1}
          disabled={option.disabled} onClick={() => onValueChange(option.value)}
          className={segmentItemClassName(option.value === value)}>
          {option.icon}<span className="truncate">{option.label}</span>{option.trailing}
        </button>
      ))}
    </div>
  )
}
