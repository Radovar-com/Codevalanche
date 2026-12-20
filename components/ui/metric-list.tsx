import * as React from "react"

import { cn } from "@/lib/utils"
import { CARD_SURFACE_CLASS } from "@/lib/ui/surface-styles"

/**
 * Measured values under shared column headings. A row is a name,
 * an optional second line, its numbers (aligned
 * at the end, in tabular figures) and an optional action at the inline end.
 * `depth` indents a row under the one it belongs to (logical padding, so RTL
 * indents from the right). Every visible word comes from the caller, already
 * localized; a row with no action leaves the action cell empty (no disabled
 * control). Every row shares the list's columns (subgrid), so a wide
 * heading, value or an action that opens into a question moves the whole
 * column, never one row out of line.
 */
function MetricList({ label, columns, actionLabel, className, children }: {
  /** Names the whole list for screen readers. */
  label: string
  /** The name column's heading first, then one heading per number. */
  columns: readonly string[]
  /** Heading of the action column, read by screen readers only. */
  actionLabel: string
  className?: string
  children: React.ReactNode
}) {
  const style = { "--cv-metric-count": Math.max(columns.length - 1, 0) } as React.CSSProperties
  return (
    <div
      role="table"
      aria-label={label}
      data-slot="metric-list"
      style={style}
      className={cn(CARD_SURFACE_CLASS, "grid grid-cols-[minmax(0,1fr)_repeat(var(--cv-metric-count),minmax(4.5rem,auto))_minmax(4.5rem,auto)] gap-x-3 w-full min-w-0 overflow-hidden", className)}
    >
      <div role="rowgroup" className="col-span-full grid grid-cols-subgrid">
        <div
          role="row"
          className="col-span-full grid grid-cols-subgrid items-center gap-x-3 border-b border-[var(--cv-border-subtle)] px-3 py-1 text-platform-caption font-medium text-[var(--cv-fg-muted)]"
        >
          {columns.map((column, index) => (
            <span key={column} role="columnheader" className={cn("truncate", index > 0 && "text-end")}>{column}</span>
          ))}
          <span role="columnheader" className="sr-only">{actionLabel}</span>
        </div>
      </div>
      <div role="rowgroup" className="col-span-full grid grid-cols-subgrid">{children}</div>
    </div>
  )
}

function MetricRow({ title, detail, depth = 0, metrics, action, className }: {
  title: React.ReactNode
  detail?: React.ReactNode
  /** 0 for a top row; each level indents one step. */
  depth?: number
  /** One value per number column, already formatted. */
  metrics: readonly React.ReactNode[]
  action?: React.ReactNode
  className?: string
}) {
  const indent = { paddingInlineStart: `calc(var(--cv-space-3) * ${Math.min(Math.max(depth, 0), 6)})` }
  return (
    <div
      role="row"
      data-slot="metric-row"
      className={cn(
        "col-span-full grid grid-cols-subgrid items-center gap-x-3 border-b border-[var(--cv-border-subtle)] px-3 py-1 last:border-b-0",
        className,
      )}
    >
      <span role="cell" className="min-w-0" style={indent}>
        <span className="block truncate text-platform-label text-[var(--cv-fg)]">{title}</span>
        {detail ? <span className="block truncate text-platform-caption text-[var(--cv-fg-muted)]">{detail}</span> : null}
      </span>
      {metrics.map((metric, index) => (
        <span key={index} role="cell" className="text-end text-platform-caption tabular-nums text-[var(--cv-fg-secondary)]">{metric}</span>
      ))}
      <span role="cell" className="flex justify-end">{action}</span>
    </div>
  )
}

export { MetricList, MetricRow }
