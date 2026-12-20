"use client"

import * as React from "react"
import { Check } from "@/components/ui/icons"

import { cn } from "@/lib/utils"
import { PLATFORM_FOCUS_RING_INSET_CLASS, PLATFORM_ICON_MD_CLASS, PLATFORM_TRANSITION_COLORS_CLASS } from "@/lib/ui/interaction-styles"
import { CARD_SURFACE_CLASS } from "@/lib/ui/surface-styles"
import { handleSegmentKeyDown } from "./segmented-control"

/**
 * A short list of places to choose one from, in a card (owner, 8 Nov 2026:
 * New task's "where does the agent work" box). The rows are the latest
 * choices; `footer` holds the way to every other choice, usually a menu.
 * Every visible word comes from the caller, already localized.
 */
function ChoiceList({ label, footer, className, children }: {
  label: string
  footer?: React.ReactNode
  className?: string
  children: React.ReactNode
}) {
  return (
    <div data-slot="choice-list" className={cn(CARD_SURFACE_CLASS, "w-full min-w-0 overflow-hidden", className)}>
      <div role="radiogroup" aria-label={label} onKeyDown={handleSegmentKeyDown} className="flex flex-col p-1">
        {children}
      </div>
      {footer ? <div data-slot="choice-list-footer" className="border-t border-[var(--cv-border-subtle)] p-1">{footer}</div> : null}
    </div>
  )
}

type ChoiceListItemProps = Omit<React.ComponentProps<"button">, "onSelect" | "children"> & {
  icon?: React.ReactNode
  label: React.ReactNode
  description?: React.ReactNode
  selected: boolean
  onSelect: () => void
}

/** One row: icon, name, an optional second line, and a check on the chosen one. */
function ChoiceListItem({ icon, label, description, selected, onSelect, className, type = "button", ...props }: ChoiceListItemProps) {
  return (
    <button
      type={type}
      role="radio"
      aria-checked={selected}
      data-segment=""
      data-slot="choice-list-item"
      data-selected={selected ? "" : undefined}
      tabIndex={selected ? 0 : -1}
      onClick={onSelect}
      className={cn(
        "ui-hover-surface flex w-full min-w-0 items-center gap-2 rounded-[var(--cv-radius-control)] px-2 py-1 text-start text-platform-label text-[var(--cv-fg)]",
        PLATFORM_TRANSITION_COLORS_CLASS,
        PLATFORM_FOCUS_RING_INSET_CLASS,
        className,
      )}
      {...props}
    >
      {icon ? <span aria-hidden="true" className="flex shrink-0 text-[var(--cv-fg-muted)] [&_svg]:h-4 [&_svg]:w-4">{icon}</span> : null}
      <span className="min-w-0 flex-1">
        <span className="block truncate">{label}</span>
        {description ? <span className="block truncate text-platform-caption text-[var(--cv-fg-muted)]">{description}</span> : null}
      </span>
      {selected ? <Check aria-hidden="true" className={cn(PLATFORM_ICON_MD_CLASS, "shrink-0 text-[var(--cv-fg)]")} /> : null}
    </button>
  )
}

export { ChoiceList, ChoiceListItem }
