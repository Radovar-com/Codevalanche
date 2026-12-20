"use client"

import * as React from "react"
import { Ban, Check, ErrorNotice, ShieldQuestion } from "@/components/ui/icons"
import { DisclosureChevron } from "./disclosure-chevron"

import { cn } from "@/lib/utils"
import { PLATFORM_FOCUS_RING_INSET_CLASS } from "@/lib/ui/interaction-styles"
import { Spinner } from "./spinner"
import { TextShimmer } from "./text-effects"
import { ProgressBar, ProgressRing, type ProgressTone } from "./progress"
import { AnimatedNumber } from "./animated-number"
import { ChatCard } from "./chat-card"
import { GrowIn } from "./show-more"

/* Pieces for agents at work. They render state the caller already owns
   (runs, tools, approvals); none of them decides anything. Every visible word
   comes from the caller, localized. */

export type ToolStatus = "running" | "done" | "error" | "needs-approval" | "denied"

const STATUS_ICON: Record<Exclude<ToolStatus, "running">, React.ReactNode> = {
  done: <Check className="size-[var(--cv-icon)] text-[var(--cv-success)]" />,
  error: <ErrorNotice className="size-[var(--cv-icon)] text-[var(--cv-danger)]" />,
  "needs-approval": <ShieldQuestion className="size-[var(--cv-icon)] text-[var(--cv-warning)]" />,
  denied: <Ban className="size-[var(--cv-icon)] text-[var(--cv-fg-muted)]" />,
}

/**
 * A tool's state mark: the spinner turns into the result (a check, an alert,
 * a shield, a ban) with a small spring instead of being replaced. Keep the
 * mark mounted while the status changes, or there is nothing to morph.
 * Decorative: the caller says the state in words (a title, sr-only text).
 */
function ToolStatusMark({ status, size = "md", className }: { status: ToolStatus; size?: "sm" | "md"; className?: string }) {
  const box = size === "sm" ? "size-[var(--cv-icon)]" : "size-[var(--cv-icon)]"
  return (
    <span
      aria-hidden="true"
      data-slot="tool-status-mark"
      data-status={status}
      className={cn("cv-swap shrink-0 text-[var(--cv-fg-muted)]", box, size === "sm" && "[&_svg]:size-[var(--cv-icon)]", className)}
      data-swapped={status === "running" ? undefined : ""}
    >
      <span data-swap="a" className="grid place-items-center"><Spinner size="sm" /></span>
      <span data-swap="b" className="grid place-items-center">{status === "running" ? null : STATUS_ICON[status]}</span>
    </span>
  )
}

/**
 * The header of a run's tool calls: shimmering "Using 3 tools" while active,
 * then "Used 3 tools · 4.2 s"; the tools' marks stack on the end and the stack
 * widens when one joins. Rows go inside as children.
 */
function ToolGroup({ title, active, meta, marks, children, className }: {
  title: React.ReactNode
  active: boolean
  /** e.g. the total duration once finished. */
  meta?: React.ReactNode
  /** One short mark per tool (an icon or a letter), newest last. */
  marks?: readonly { key: string; node: React.ReactNode }[]
  children?: React.ReactNode
  className?: string
}) {
  return (
    <section data-slot="tool-group" aria-busy={active || undefined} className={cn("min-w-0 overflow-hidden rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)]", className)}>
      <header className="flex min-w-0 items-center gap-2 px-3 py-2 text-platform-label font-semibold text-[var(--cv-fg)]">
        <TextShimmer active={active} className="truncate">{title}</TextShimmer>
        {meta ? <span className="shrink-0 font-normal tabular-nums text-[var(--cv-fg-muted)]">{meta}</span> : null}
        {marks && marks.length ? (
          <span aria-hidden="true" className="ms-auto flex shrink-0">
            {marks.map(mark => (
              <span key={mark.key} className="cv-tool-mark -ms-2 grid size-[var(--cv-icon-lg)] place-items-center rounded-[var(--cv-radius-control)] border border-[var(--cv-surface)] bg-[var(--cv-surface-raised)] text-platform-caption font-semibold text-[var(--cv-fg-secondary)] first:ms-0 [&_svg]:size-[var(--cv-icon)]">{mark.node}</span>
            ))}
          </span>
        ) : null}
      </header>
      <div className="grid">{children}</div>
    </section>
  )
}

/**
 * One tool call. Arrives by growing in. While running a spinner turns; when
 * it ends the status mark swaps in. With `details`, the row opens in place to
 * show input and output (approved exception to "no accordions": chat only).
 */
function ToolRow({ status, title, detail, meta, details, expandLabel, collapseLabel, className }: {
  status: ToolStatus
  title: React.ReactNode
  /** The tool's target in mono: a path, a command, a query. */
  detail?: React.ReactNode
  /** e.g. duration. */
  meta?: React.ReactNode
  details?: React.ReactNode
  expandLabel?: string
  collapseLabel?: string
  className?: string
}) {
  const [open, setOpen] = React.useState(false)
  const contentId = React.useId()
  const body = (
    <>
      <ToolStatusMark status={status} />
      <span className="min-w-0 flex-1 truncate">
        <span className="font-semibold text-[var(--cv-fg)]">{title}</span>
        {detail ? <> <code className="rounded-[var(--cv-radius-control)] bg-[var(--cv-surface-raised)] px-1 py-0 font-mono text-platform-caption text-[var(--cv-fg-secondary)]">{detail}</code></> : null}
      </span>
      {meta ? <span className="shrink-0 text-platform-caption tabular-nums text-[var(--cv-fg-muted)]">{meta}</span> : null}
      {details ? <DisclosureChevron open={open} className="text-[var(--cv-fg-muted)]" /> : null}
    </>
  )
  const rowClass = "flex w-full min-w-0 items-center gap-2 border-t border-[var(--cv-border-subtle)] px-3 py-2 text-start text-platform-caption text-[var(--cv-fg-secondary)]"
  return (
    <GrowIn className={className}>
      <div data-slot="tool-row" data-status={status}>
        {details ? (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={contentId}
            title={open ? collapseLabel : expandLabel}
            onClick={() => setOpen(value => !value)}
            className={cn(rowClass, "cv-control ui-hover-surface outline-none", PLATFORM_FOCUS_RING_INSET_CLASS)}
          >{body}</button>
        ) : <div className={rowClass}>{body}</div>}
        {details ? (
          <GrowIn id={contentId} open={open}>
            <div className="border-t border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] px-3 py-2 text-platform-caption text-[var(--cv-fg-secondary)]">{details}</div>
          </GrowIn>
        ) : null}
      </div>
    </GrowIn>
  )
}

export type PlanStep = { id: string; label: React.ReactNode; status: "pending" | "current" | "done"; /** At the row's end: who does it (an agent pill). */ aside?: React.ReactNode }

/** An agent's plan: the current step shimmers, finished steps get a check that
 *  draws itself and settles with a small bounce. */
function AgentPlan({ steps, label, className }: { steps: readonly PlanStep[]; label: string; className?: string }) {
  return (
    <ol data-slot="agent-plan" aria-label={label} className={cn("grid", className)}>
      {steps.map(step => (
        <li key={step.id} aria-current={step.status === "current" ? "step" : undefined} className={cn(
          "flex min-w-0 items-center gap-[var(--cv-space-2)] py-[var(--cv-space-1)] text-platform-body leading-[calc(22/14)] transition-colors duration-[var(--cv-dur-base)]",
          step.status === "pending" ? "text-[var(--cv-fg-muted)]" : step.status === "current" ? "text-[var(--cv-fg)]" : "text-[var(--cv-fg-secondary)]",
        )}>
          <span data-status={step.status} aria-hidden="true" className={cn(
            "cv-plan-mark grid size-[var(--cv-chat-icon)] shrink-0 place-items-center rounded-full border",
            step.status === "done" ? "border-[var(--cv-accent)] bg-[var(--cv-accent)] text-[var(--cv-accent-contrast)]"
              : step.status === "current" ? "border-[var(--cv-accent)] shadow-[0_0_0_3px_var(--cv-accent-subtle)]"
                : "border-[var(--cv-border-strong)]",
          )}>
            {step.status === "done" ? (
              <Check data-glyph="" className="cv-draw size-[calc(var(--cv-icon)*0.625)]" />
            ) : null}
          </span>
          <TextShimmer active={step.status === "current"} className="min-w-0 flex-1 truncate">{step.label}</TextShimmer>
          {step.aside ? <span className="ms-auto shrink-0">{step.aside}</span> : null}
        </li>
      ))}
    </ol>
  )
}

/**
 * An agent asking for permission. Rises in with one soft pulse so it is
 * noticed without alarm. The decision buttons are the caller's (library
 * Buttons), so permission logic stays where it lives today.
 */
function ApprovalCard({ icon, children, actions, className }: {
  icon?: React.ReactNode
  children: React.ReactNode
  actions: React.ReactNode
  className?: string
}) {
  return (
    <div data-slot="approval-card" role="group" className={cn("cv-approval grid gap-3 rounded-[var(--cv-radius-panel)] border border-[color-mix(in_srgb,var(--cv-accent)_30%,var(--cv-border-subtle))] bg-[var(--cv-surface)] p-3", className)}>
      <div className="flex min-w-0 gap-2 text-platform-label text-[var(--cv-fg)]">
        <span aria-hidden="true" className="mt-1 shrink-0 text-[var(--cv-accent)] [&_svg]:size-[var(--cv-icon)]">{icon ?? <ShieldQuestion />}</span>
        <div className="min-w-0">{children}</div>
      </div>
      <div className="flex flex-wrap justify-end gap-2">{actions}</div>
    </div>
  )
}

/**
 * How much of the model's context the conversation uses: a ring that fills on
 * a spring, the share rolling like a counter, turning to warning at 80% and
 * danger at 95%.
 */
function ContextMeter({ used, total, label, caption, formatPercent, className }: {
  used: number
  total: number
  /** Localized name, e.g. "Context used". */
  label: string
  /** Localized detail under the number, e.g. "of 200,000 tokens". */
  caption?: React.ReactNode
  formatPercent: (share: number) => string
  className?: string
}) {
  const share = total > 0 ? Math.min(1, Math.max(0, used / total)) : 0
  const tone: ProgressTone = share >= 0.95 ? "danger" : share >= 0.8 ? "warning" : "accent"
  return (
    <div data-slot="context-meter" className={cn("flex min-w-0 items-center gap-3", className)}>
      <ProgressRing value={share} tone={tone} label={label} size={52} thickness={5} />
      <div className="grid min-w-0">
        <AnimatedNumber value={share} format={formatPercent} className="text-platform-title font-semibold text-[var(--cv-fg)]" />
        {caption ? <span className="truncate text-platform-caption text-[var(--cv-fg-muted)]">{caption}</span> : null}
      </div>
    </div>
  )
}

/**
 * A plan as a card (SPEC-SINCRONIZARE "Planul"): its title, how many are done
 * at the end ("2 of 4 done"), a thin progress bar, then the steps, each with
 * who does it at its end. Every word comes from the caller.
 */
function PlanCard({ title, progressLabel, steps, className }: { title: string; progressLabel: string; steps: readonly PlanStep[]; className?: string }) {
  const done = steps.filter(step => step.status === "done").length
  return (
    <ChatCard data-slot="plan-card" title={title} meta={progressLabel} className={className}>
      <ProgressBar value={steps.length ? done / steps.length : 0} size="sm" label={progressLabel} className="mt-1" />
      <AgentPlan steps={steps} label={title} className="mt-2" />
    </ChatCard>
  )
}

export { GrowIn, ToolGroup, ToolRow, ToolStatusMark, AgentPlan, PlanCard, ApprovalCard, ContextMeter }
