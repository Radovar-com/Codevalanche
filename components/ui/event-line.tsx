"use client"
import * as React from "react"

import { cn } from "@/lib/utils"
import { CHAT_EVENT_LINE_INSET_CLASS, CHAT_ICON_CLASS, CHAT_LINE_END_CLASS, CHAT_META_CLASS } from "@/lib/ui/conversation-styles"
import { ShowMore, useClampedText } from "./show-more"

export type EventLineTone = "neutral" | "success" | "warning" | "danger" | "merge"

const ICON_TONE: Record<EventLineTone, string> = {
  neutral: "text-[var(--cv-fg-muted)]",
  success: "text-[var(--cv-success)]",
  warning: "text-[var(--cv-warning)]",
  danger: "text-[var(--cv-danger)]",
  merge: "text-[var(--ui-merge)]",
}

/**
 * One thing that happened, in one sentence (SPEC-SINCRONIZARE "Event line"):
 * the icon in its tone, the sentence, the time at the end. Grey lines are
 * information only: they never count as unread. `action` sits after the
 * sentence (for example "Try again") and is drawn as a text button whatever
 * button is passed (`[data-slot="event-line-action"]` in ui-library.css): the
 * line keeps its height and its distance to the next line; boxed buttons live
 * in cards.
 *
 * An event uses the conversation's smaller type. Its icon and time sit
 * at opposite edges of the conversation column.
 */
function EventLine({ icon, tone = "neutral", time, timeLabel, action, quote, showAllLabel, showLessLabel, className, children, ...props }: React.ComponentProps<"div"> & {
  icon: React.ReactNode
  tone?: EventLineTone
  /** Shown at the end, e.g. "21:12". */
  time?: string | null
  /** The full date and time, for the hover. */
  timeLabel?: string | null
  action?: React.ReactNode
  /**
   * Words the sentence carries with it (the message sent to an agent). They
   * continue the sentence on its one line and open in place. Pass the
   * localized names for the expand and collapse button.
   */
  quote?: React.ReactNode
  showAllLabel?: string
  showLessLabel?: string
}) {
  const [open, setOpen] = React.useState(false)
  const textId = React.useId()
  const { ref, overflows } = useClampedText<HTMLSpanElement>(open, quote)
  const more = quote != null && (overflows || open)
  const disclosureLabel = open ? showLessLabel : showAllLabel
  return (
    <div data-slot="event-line" data-tone={tone} className={cn("flex min-w-0 items-start gap-[var(--cv-space-2)]", CHAT_META_CLASS, CHAT_EVENT_LINE_INSET_CLASS, className)} {...props}>
      <span aria-hidden className={cn(CHAT_ICON_CLASS, "[&_svg]:size-[var(--cv-icon)]", ICON_TONE[tone])}>{icon}</span>
      <span id={quote != null ? textId : undefined} ref={quote != null ? ref : undefined}
        data-open={quote != null && open ? "" : undefined}
        className={cn("min-w-0 flex-1 break-words", quote != null && "cv-clamped whitespace-pre-wrap", quote != null && !open && overflows && "cv-clamp-fade-inline")}>
        {children}
        {quote != null ? <>{" "}<span data-slot="event-line-quote">{quote}</span></> : null}
        {action ? <span data-slot="event-line-action" className="ms-[var(--cv-space-2)] inline-flex h-[1lh] items-center align-bottom">{action}</span> : null}
      </span>
      {more ? <span className={CHAT_LINE_END_CLASS}><ShowMore open={open} aria-controls={textId} aria-label={disclosureLabel} title={disclosureLabel}
        onClick={() => setOpen(value => !value)} /></span> : null}
      {time ? <time title={timeLabel ?? undefined} className="shrink-0 tabular-nums">{time}</time> : null}
    </div>
  )
}

export { EventLine }
