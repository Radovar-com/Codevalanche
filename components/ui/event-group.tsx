"use client"
import * as React from "react"

import { cn } from "@/lib/utils"
import { CHAT_EVENT_LINE_INSET_CLASS, CHAT_ICON_CLASS, CHAT_META_CLASS } from "@/lib/ui/conversation-styles"
import { PLATFORM_FOCUS_RING_INSET_CLASS } from "@/lib/ui/interaction-styles"
import { DisclosureChevron } from "./disclosure-chevron"
import { GrowIn } from "./show-more"

/**
 * Several things of one kind that happened, folded into one line ("5 agents
 * reported"), the way Claude's project chat folds its threads' reports: the
 * line is closed by default and opens in place to its own event lines.
 *
 * 16 Nov 2026 (Maintainer, "prea încărcat"): the Coordinator's chat showed every
 * agent's report as its own card; the reports are for the Coordinator, the
 * owner reads its summary. The folded line keeps them one click away.
 *
 * It is an `EventLine` in every measure (the meta voice, the column edges,
 * the icon box, the time at the end), with the conversation's chevron after
 * the sentence; the open lines sit under it one icon step in, so their icons
 * stand under the folded sentence's first letter.
 */
function EventGroup({ icon, summary, time, timeLabel, defaultOpen = false, className, children, ...props }: Omit<React.ComponentProps<"section">, "summary"> & {
  icon: React.ReactNode
  /** The folded sentence, e.g. "5 agents reported: Checkout, Login +3". */
  summary: React.ReactNode
  /** Shown at the end: the newest line's time. */
  time?: string | null
  timeLabel?: string | null
  defaultOpen?: boolean
}) {
  const [open, setOpen] = React.useState(defaultOpen)
  const contentId = React.useId()
  return (
    <section data-slot="event-group" data-open={open ? "" : undefined} className={cn("min-w-0", className)} {...props}>
      <button type="button" aria-expanded={open} aria-controls={contentId} onClick={() => setOpen(value => !value)}
        className={cn("ui-hover-surface flex w-full min-w-0 items-start gap-[var(--cv-space-2)] rounded-[var(--cv-radius-control)] text-start",
          CHAT_META_CLASS, CHAT_EVENT_LINE_INSET_CLASS, PLATFORM_FOCUS_RING_INSET_CLASS)}>
        <span aria-hidden className={cn(CHAT_ICON_CLASS, "[&_svg]:size-[var(--cv-icon)]")}>{icon}</span>
        <span className="flex min-w-0 flex-1 items-start gap-[var(--cv-space-1)]">
          <span className="min-w-0 truncate">{summary}</span>
          <DisclosureChevron open={open} size="sm" />
        </span>
        {time ? <time title={timeLabel ?? undefined} className="shrink-0 tabular-nums">{time}</time> : null}
      </button>
      <GrowIn id={contentId} open={open}>
        <div data-slot="event-group-lines" className="grid ps-[calc(var(--cv-chat-icon)+var(--cv-space-2))]">
          {children}
        </div>
      </GrowIn>
    </section>
  )
}

export { EventGroup }
