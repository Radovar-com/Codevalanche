"use client"

import * as React from "react"

import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { ErrorNotice, Warning, X } from "@/components/ui/icons"
import { ProgressBar, type ProgressTone } from "@/components/ui/progress"
import { cn } from "@/lib/utils"

/** How hard a machine is working: the three levels every load surface shares. */
export type LoadLevel = "none" | "elevated" | "severe"

const LEVEL_TONE: Record<LoadLevel, ProgressTone> = { none: "accent", elevated: "warning", severe: "danger" } // none is drawn grey, see LoadMeter
const LEVEL_INK: Record<LoadLevel, string> = {
  none: "text-[var(--cv-fg-muted)]",
  elevated: "text-[var(--cv-warning)]",
  severe: "text-[var(--cv-danger)]",
}

export type PressureNoticeItem = {
  id: string
  /** What people call it: a task's title, an agent's name. Long names are cut with an ellipsis. */
  label: string
  /** One quiet fact under the name ("Processor 41% · 2.1 GB"). */
  detail?: string
  /** One small action at the row's end, or its state ("Stopping…"). */
  action?: React.ReactNode
  /** A sentence about this row that the person must read (a Stop that failed). */
  note?: string
}

/**
 * A quiet notice that a machine is working too hard, sized for the sidebar.
 *
 * The first line names the worst problem in plain words; further problems sit
 * under it. `items` lists what weighs the most, each with one action. `hide`
 * is a menu of how long to keep the notice away. It is `status`, not `alert`:
 * the person is told once, politely, and nothing interrupts them.
 *
 * Every word comes from the caller, already localized. The notice decides
 * nothing: when to show it, what the actions do and how long "hide" lasts stay
 * with the caller.
 */
function PressureNotice({ level, title, details = [], itemsLabel, items = [], hide, className, ...rest }: Omit<React.ComponentProps<"div">, "title"> & {
  level: Exclude<LoadLevel, "none">
  title: string
  details?: readonly string[]
  itemsLabel?: string
  items?: readonly PressureNoticeItem[]
  hide?: {
    label: string
    /** A short heading inside the menu ("Hide"). */
    heading?: string
    options: readonly { value: string; label: string }[]
    onSelect: (value: string) => void
  }
  className?: string
}) {
  const Icon = level === "severe" ? ErrorNotice : Warning
  return (
    <div
      role="status"
      aria-live="polite"
      data-slot="pressure-notice"
      data-level={level}
      {...rest}
      className={cn(
        "cv-rise-in grid min-w-0 gap-1.5 rounded-[var(--cv-radius-panel)] border px-2.5 py-2 text-platform-caption",
        level === "severe"
          ? "border-[color-mix(in_srgb,var(--cv-danger)_34%,var(--cv-border-subtle))] bg-[color-mix(in_srgb,var(--cv-danger)_6%,var(--cv-surface))]"
          : "border-[color-mix(in_srgb,var(--cv-warning)_34%,var(--cv-border-subtle))] bg-[color-mix(in_srgb,var(--cv-warning)_6%,var(--cv-surface))]",
        className,
      )}
    >
      <div className="flex min-w-0 items-start gap-2">
        <Icon aria-hidden="true" className={cn("mt-px size-[var(--cv-icon)] shrink-0", LEVEL_INK[level])} />
        <div className="grid min-w-0 flex-1 gap-0.5">
          <p className="text-platform-label font-semibold leading-snug text-[var(--cv-fg)] [overflow-wrap:anywhere]">{title}</p>
          {details.map(line => <p key={line} className="leading-snug text-[var(--cv-fg-secondary)] [overflow-wrap:anywhere]">{line}</p>)}
        </div>
        {hide ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon-xs" aria-label={hide.label} title={hide.label} className="-me-1 -mt-0.5 shrink-0 text-[var(--cv-fg-muted)]">
                <X aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-44">
              {hide.heading ? <DropdownMenuLabel>{hide.heading}</DropdownMenuLabel> : null}
              {hide.options.map(option => (
                <DropdownMenuItem key={option.value} data-value={option.value} onSelect={() => hide.onSelect(option.value)}>{option.label}</DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </div>
      {items.length > 0 ? (
        <div className="grid min-w-0 gap-0.5 ps-[calc(var(--cv-icon)+0.5rem)]">
          {itemsLabel ? <p className="pt-0.5 text-[var(--cv-fg-muted)]">{itemsLabel}</p> : null}
          <ul className="grid min-w-0 gap-0.5">
            {items.map(item => (
              <li key={item.id} data-slot="pressure-notice-item" className="grid min-w-0 gap-0.5">
                {/* On a narrow sidebar the action wraps under the name rather than cutting it to a few letters. */}
                {/* A name keeps its own direction (an English title cut at its end in Arabic) but sits on the panel's side. */}
                <div className="flex min-h-[var(--cv-control-sm)] min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span dir="auto" className="min-w-[5rem] flex-1 truncate text-left [[dir=rtl]_&]:text-right font-medium text-[var(--cv-fg)]" title={item.label}>{item.label}</span>
                  {item.action ? <div className="shrink-0">{item.action}</div> : null}
                </div>
                {item.detail ? <span className="-mt-0.5 leading-snug text-[var(--cv-fg-muted)] [overflow-wrap:anywhere]">{item.detail}</span> : null}
                {item.note ? <p className="leading-snug text-[var(--cv-danger)] [overflow-wrap:anywhere]">{item.note}</p> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  )
}

/**
 * One measured quantity of a machine: a name, its value in words, and a thin
 * bar whose colour follows the load level (calm, warning, danger). Colour never
 * speaks alone: `levelLabel` says the level in words when it is not calm, and
 * `badge` marks the row (the drive Codevalanche works on).
 */
function LoadMeter({ icon, label, value, fraction, level, levelLabel, badge, title, className }: {
  icon?: React.ReactNode
  label: string
  value: string
  /** How full, 0..1; null draws no bar. */
  fraction: number | null
  level: LoadLevel
  levelLabel?: string
  badge?: React.ReactNode
  title?: string
  className?: string
}) {
  return (
    <div data-slot="load-meter" data-level={level} title={title} className={cn("grid min-w-0 gap-1 px-2 py-1.5", className)}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-platform-caption">
        {icon ? <span aria-hidden="true" className="flex shrink-0 text-[var(--cv-fg-muted)] [&_svg]:size-[var(--cv-icon)]">{icon}</span> : null}
        {/* bdi: a drive letter ("E:") keeps its order inside a right-to-left sentence. */}
        <bdi className="shrink-0 font-medium text-[var(--cv-fg)]">{label}</bdi>
        {badge ? <span className="shrink-0">{badge}</span> : null}
        {/* On a narrow pane the value moves under the name instead of being cut. */}
        <span className="ms-auto min-w-0 text-end tabular-nums text-[var(--cv-fg-secondary)]">
          {levelLabel && level !== "none" ? <span className={cn("me-1.5 font-medium", LEVEL_INK[level])}>{levelLabel}</span> : null}
          {value}
        </span>
      </div>
      {fraction === null ? null : (
        <ProgressBar
          size="sm"
          value={fraction}
          tone={LEVEL_TONE[level]}
          label={`${label}: ${value}`}
          // Calm is quiet: the bar is the text's own grey, so only warning and danger draw colour.
          indicatorProps={level === "none" ? { style: { background: "var(--cv-fg-muted)" } } : undefined}
        />
      )}
    </div>
  )
}

export { LoadMeter, PressureNotice }
