import * as React from "react"

import { cn } from "@/lib/utils"

/** A small wave, repeated along the line (SPEC-SINCRONIZARE "Nou" divider). */
const WAVE = "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='6' viewBox='0 0 12 6'%3E%3Cpath d='M0 3 Q3 0 6 3 T12 3' fill='none' stroke='black' stroke-width='1.4'/%3E%3C/svg%3E\") left center / 12px 6px repeat-x"

/**
 * A thin centred line with a short label in the middle: where the chat
 * changes hands ("Context handoff") or where the unread messages start
 * ("New"). `accent` draws the line and label in the accent color; `wavy`
 * draws the line as a small wave, for "New".
 */
function LabeledDivider({ label, tone = "muted", shape = "straight", icon, className, children, ...props }: React.ComponentProps<"div"> & {
  label: string
  tone?: "muted" | "accent"
  shape?: "straight" | "wavy"
  icon?: React.ReactNode
}) {
  const wavy = shape === "wavy"
  const line = cn(wavy ? "h-1.5 flex-1 bg-current opacity-70" : "h-px flex-1", !wavy && (tone === "accent" ? "bg-current opacity-40" : "bg-[var(--cv-border-subtle)]"))
  const lineStyle = wavy ? { mask: WAVE, WebkitMask: WAVE } : undefined
  return (
    <div
      role="separator"
      aria-label={label}
      data-slot="labeled-divider"
      data-tone={tone}
      data-shape={shape}
      className={cn(
        "flex items-center gap-3 text-platform-caption",
        tone === "accent" ? "text-[var(--cv-accent)]" : "text-[var(--cv-fg-muted)]",
        className,
      )}
      {...props}
    >
      <span aria-hidden className={line} style={lineStyle} />
      <span aria-hidden className="flex min-w-0 max-w-[80%] items-center gap-2">
        {icon}
        {children ?? <span className="shrink-0 font-semibold">{label}</span>}
      </span>
      <span aria-hidden className={line} style={lineStyle} />
    </div>
  )
}

export { LabeledDivider }
