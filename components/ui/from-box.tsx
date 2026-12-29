"use client"
import * as React from "react"

import { cn } from "@/lib/utils"
import { ChatCard, ChatCardChip } from "./chat-card"
import { ShowMore, useClampedText } from "./show-more"

/**
 * Words someone else sent, framed as theirs (SPEC-SINCRONIZARE "De la X"
 * box and the agent window's "Task from the Coordinator" card): who it is
 * from, the time, a few lines with a disclosure chevron, and the
 * box's own actions. Never the reader's own bubble.
 *
 * 16 Nov 2026: it is the conversation's one card (`ChatCard`), at the
 * column's width, in both variants. `hero` keeps only its accent mark and
 * its three lines; the larger padding, the glow, the tile and the indent it
 * had made it a second kind of card.
 */
function FromBox({ icon, from, time, timeLabel, lines = 2, disclosureBelow, showAllLabel, showLessLabel, actions, chips, variant = "box", rich = false, className, children, ...props }:
  Omit<React.ComponentProps<"section">, "children" | "title"> & {
    icon: React.ReactNode
    /** "From Coordinator", or "Task from the Coordinator · Shop". */
    from: React.ReactNode
    time?: string | null
    timeLabel?: string | null
    /** How many lines show before "Show all" (2 for a box, 3 for the hero). */
    lines?: 2 | 3
    disclosureBelow?: boolean
    showAllLabel: string
    showLessLabel: string
    /** Extra actions at the end of the header. */
    actions?: React.ReactNode
    /** Under the words (a folder, "View changes"). */
    chips?: React.ReactNode
    variant?: "box" | "hero"
    /**
     * The words are formatted content (an answer with headings, lists, code),
     * not plain text: they are clamped by height, with a soft fade, instead
     * of by lines, and their own line breaks are left to the content.
     */
    rich?: boolean
    children: React.ReactNode
  }) {
  const [open, setOpen] = React.useState(false)
  const bodyId = React.useId()
  const { ref, overflows } = useClampedText(open, children)
  const more = overflows || open
  const label = open ? showLessLabel : showAllLabel
  const headerActions = actions || (more && !disclosureBelow) ? <>
    {actions}
    {more && !disclosureBelow ? <ShowMore open={open} aria-controls={bodyId} aria-label={label} title={label} onClick={() => setOpen(value => !value)} /> : null}
  </> : undefined
  return (
    <ChatCard data-slot="from-box" data-variant={variant}
      icon={icon} title={from} meta={time ? <time>{time}</time> : null} metaTitle={timeLabel} actions={headerActions}
      className={cn("[&>[data-slot=chat-card-body]]:mt-[var(--cv-space-2)] [&>[data-slot=chat-card-footer]]:mt-[var(--cv-space-2)]", variant === "hero" && "[&>header>[aria-hidden]]:text-[var(--cv-accent)]", className)}
      footer={chips} {...props}>
      <div id={bodyId} ref={ref} data-slot="from-box-body" data-open={open ? "" : undefined}
        className={cn("cv-clamped", lines === 3 ? "[--cv-clamp-size:3lh]" : "[--cv-clamp-size:2lh]",
          !rich && "whitespace-pre-wrap", !open && overflows && "cv-clamp-fade")}>{children}</div>
      {more && disclosureBelow ? <ShowMore open={open} aria-controls={bodyId} className="underline underline-offset-2"
        onClick={() => setOpen(value => !value)}>{label}</ShowMore> : null}
    </ChatCard>
  )
}

/** The card's chip under its older name, for the places that find it by `from-box-chip`. */
function FromBoxChip(props: Omit<React.ComponentProps<typeof ChatCardChip>, "slot">) {
  return <ChatCardChip slot="from-box-chip" {...props} />
}

export { FromBox, FromBoxChip }
