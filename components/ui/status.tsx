import * as React from "react"

import { Circle, StatusDone, StatusError, StatusPending, StatusWorking } from "@/components/ui/icons"
import { cn } from "@/lib/utils"

export type StatusTone = "neutral" | "accent" | "success" | "warning" | "danger" | "info"

const TONE_CLASS: Record<StatusTone, string> = {
  neutral: "bg-[color-mix(in_srgb,var(--cv-fg)_5.5%,transparent)] shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--cv-fg)_10%,transparent)] text-[var(--cv-fg-secondary)]",
  accent: "bg-[color-mix(in_srgb,var(--cv-accent)_8%,transparent)] shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--cv-accent)_22%,transparent)] text-[var(--cv-fg)] [--cv-pill-dot:var(--cv-accent)]",
  success: "bg-[color-mix(in_srgb,var(--cv-success)_8%,transparent)] shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--cv-success)_22%,transparent)] text-[var(--cv-fg)] [--cv-pill-dot:var(--cv-success)]",
  warning: "bg-[color-mix(in_srgb,var(--cv-warning)_8%,transparent)] shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--cv-warning)_22%,transparent)] text-[var(--cv-fg)] [--cv-pill-dot:var(--cv-warning)]",
  danger: "bg-[color-mix(in_srgb,var(--cv-danger)_8%,transparent)] shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--cv-danger)_24%,transparent)] text-[var(--cv-fg)] [--cv-pill-dot:var(--cv-danger)]",
  info: "bg-[color-mix(in_srgb,var(--cv-info)_8%,transparent)] shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--cv-info)_22%,transparent)] text-[var(--cv-fg)] [--cv-pill-dot:var(--cv-info)]",
}

/**
 * A short state label: "Running", "Needs review", "Done". Color never speaks
 * alone, so a pill always carries its words. Semantic tones carry a refined
 * leading mineral dot on a theme-adaptive neutral hairline surface.
 */
function StatusPill({ tone = "neutral", dot, indicator, className, children, ...props }: React.ComponentProps<"span"> & {
  tone?: StatusTone
  dot?: boolean
  /** Optional decorative glyph in place of the status dot. */
  indicator?: React.ReactNode
}) {
  const showDot = dot ?? tone !== "neutral"
  return (
    <span
      data-slot="status-pill"
      data-tone={tone}
      className={cn(
        "inline-flex max-w-full items-center gap-[calc(var(--cv-u)*5)] rounded-[var(--cv-radius-pill)] px-[var(--cv-space-2)] text-platform-caption font-medium leading-[1.5]",
        TONE_CLASS[tone],
        className,
      )}
      {...props}
    >
      {indicator != null
        ? <span aria-hidden="true" className="inline-flex shrink-0 items-center">{indicator}</span>
        : showDot ? <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-[var(--cv-pill-dot,currentColor)]" /> : null}
      <span className="truncate">{children}</span>
    </span>
  )
}

export type AgentState = "idle" | "working" | "waiting" | "done" | "error"

/**
 * One mark for an agent's state, the same in a tab, a card and a list:
 * working breathes, waiting (for you) is an amber ring, done is green, error
 * is red. `label` is the localized state name read by screen readers; when the
 * state is also written next to the mark, pass `decorative` instead.
 */
function AgentStatusDot({ state, label, decorative = false, size = 8, className }: {
  state: AgentState
  label?: string
  decorative?: boolean
  size?: 6 | 8 | 10
  className?: string
}) {
  const sizeClass = size === 6 ? "size-1.5" : size === 10 ? "size-[calc(var(--cv-u)*10)]" : "size-2"
  return (
    <span
      data-slot="agent-status"
      data-state={state}
      role={decorative ? undefined : "img"}
      aria-label={decorative ? undefined : label}
      aria-hidden={decorative ? true : undefined}
      className={cn("cv-status-dot", sizeClass, className)}
    />
  )
}

/**
 * The same states as a small icon, the way a thread is marked in front of its
 * title (claude.ai Projects, owner 8 Nov 2026): working is a turning arc,
 * waiting (for you) a half-filled amber circle, done a muted check, error a
 * red cross, idle an empty ring. Shapes differ, so color never speaks alone.
 */
function AgentStatusIcon({ state, label, decorative = false, size = 16, className }: {
  state: AgentState
  label?: string
  decorative?: boolean
  size?: 12 | 14 | 16
  className?: string
}) {
  const Glyph = { idle: Circle, working: StatusWorking, waiting: StatusPending, done: StatusDone, error: StatusError }[state]
  return (
    <Glyph
      data-slot="agent-status-icon"
      data-state={state}
      size={size === 14 ? "sm" : size === 16 ? "md" : size}
      aria-label={decorative ? undefined : label}
      className={cn("cv-status-icon", className)}
    />
  )
}

export { StatusPill, AgentStatusDot, AgentStatusIcon }
