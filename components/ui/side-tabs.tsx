"use client"

import type { KeyboardEvent, ReactNode } from "react"

import { cn } from "@/lib/utils"
import { PLATFORM_FOCUS_RING_INSET_CLASS } from "@/lib/ui/interaction-styles"

export type SideTabOption<T extends string> = {
  value: T
  label: ReactNode
  /** A 18px line icon before the label. */
  icon?: ReactNode
  id?: string
  controls?: string
  testId?: string
}

/**
 * A window's own sections, listed down its left side (Project settings, the
 * mission settings of 1.1.x). On a narrow window the list wraps into two
 * columns above the content. Keyboard: Up/Down (and Left/Right), Home, End;
 * activation follows focus, as in `Tabs`.
 */
export function SideTabs<T extends string>({ value, onValueChange, options, ariaLabel, title, className, testId }: {
  value: T
  onValueChange: (value: T) => void
  options: readonly SideTabOption<T>[]
  ariaLabel: string
  /** A small muted heading above the list, e.g. the window's name. */
  title?: ReactNode
  className?: string
  testId?: string
}) {
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button[role=tab]"))
    const index = tabs.indexOf(event.target as HTMLButtonElement)
    if (index < 0 || !tabs.length) return
    const rtl = getComputedStyle(event.currentTarget).direction === "rtl"
    const step = event.key === "ArrowDown" || event.key === (rtl ? "ArrowLeft" : "ArrowRight") ? 1
      : event.key === "ArrowUp" || event.key === (rtl ? "ArrowRight" : "ArrowLeft") ? -1 : 0
    const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : step ? (index + step + tabs.length) % tabs.length : -1
    if (next < 0) return
    event.preventDefault()
    tabs[next].focus()
    tabs[next].click()
  }
  return (
    <div data-slot="side-tabs" data-testid={testId} className={cn(
      "flex min-h-0 flex-col gap-1 overflow-y-auto border-b border-[var(--cv-border-subtle)] bg-[color-mix(in_srgb,var(--cv-surface-raised)_55%,var(--cv-surface))] px-3 py-3 sm:border-b-0 sm:border-e",
      className,
    )}>
      {title ? <div className="px-3 pb-2 pt-1 text-platform-caption text-[var(--cv-fg-muted)]">{title}</div> : null}
      <div role="tablist" aria-orientation="vertical" aria-label={ariaLabel} onKeyDown={onKeyDown} className="grid grid-cols-2 gap-1 sm:flex sm:flex-col">
        {options.map(option => {
          const selected = option.value === value
          return <button key={option.value} type="button" role="tab" id={option.id} aria-controls={option.controls} aria-selected={selected}
            tabIndex={selected ? 0 : -1} data-testid={option.testId} data-state={selected ? "active" : "inactive"} onClick={() => onValueChange(option.value)}
            className={cn("cv-control flex h-[var(--cv-control-md)] w-full min-w-0 shrink-0 items-center gap-2 rounded-[var(--cv-radius-control)] px-3 text-start outline-none transition-colors",
              selected ? "bg-[var(--cv-surface-hover)] font-semibold text-[var(--codevalanche-neutral-900)]"
                : "ui-hover-surface font-normal text-[var(--cv-fg-secondary)]",
              PLATFORM_FOCUS_RING_INSET_CLASS)}>
            {option.icon ? <span aria-hidden className="flex size-[var(--cv-icon)] shrink-0 items-center justify-center [&_svg]:size-[var(--cv-icon)]">{option.icon}</span> : null}
            <span className="min-w-0 truncate text-platform-body">{option.label}</span>
          </button>
        })}
      </div>
    </div>
  )
}
