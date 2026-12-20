import * as React from "react"

import { cn } from "@/lib/utils"
import { CHAT_CARD_CLASS, CHAT_ICON_CLASS, CHAT_LINE_END_CLASS, CHAT_META_CLASS, CHAT_TEXT_CLASS, CHAT_TITLE_CLASS } from "@/lib/ui/conversation-styles"

type ChatCardTone = "neutral" | "attention" | "danger"

const TONE: Record<ChatCardTone, { box: string; ink: string }> = {
  neutral: { box: "", ink: "text-[var(--cv-fg-muted)]" },
  // Something waits for the owner: a tint and the warning ink, never a different shape.
  attention: { box: "border-[color-mix(in_srgb,var(--cv-warning)_38%,var(--cv-border-subtle))] bg-[color-mix(in_srgb,var(--cv-warning)_9%,transparent)]", ink: "text-[var(--cv-warning)]" },
  danger: { box: "border-[color-mix(in_srgb,var(--cv-danger)_34%,var(--cv-border-subtle))] bg-[color-mix(in_srgb,var(--cv-danger)_8%,transparent)]", ink: "text-[var(--cv-danger)]" },
}

/**
 * The one card of a conversation (16 Nov 2026). Whatever stands in a chat as
 * a framed block -- words an agent sent, the task from the coordinator, a
 * plan, a conflict to settle, a turn's changes -- is this card, so they all
 * share one width (the column's), one radius, one padding and one anatomy:
 *
 *   header   icon · title ................. actions · meta (time, "2 of 4")
 *   body     the words, starting at the card's own inset
 *   footer   chips, "Show all", then the decisions (one primary at most)
 *
 * `tone` tints the card when it needs the owner (`attention`) or failed
 * (`danger`); the shape never changes. Every word comes from the caller.
 */
function ChatCard({ tone = "neutral", density = "default", icon, title, meta, metaTitle, actions, footer, className, children, ...props }: Omit<React.ComponentProps<"section">, "title"> & {
  tone?: ChatCardTone
  density?: "default" | "compact"
  icon?: React.ReactNode
  title?: React.ReactNode
  /** At the header's end: a time, "2 of 4 done". */
  meta?: React.ReactNode
  /** The hover of `meta` (a full date). */
  metaTitle?: string | null
  /** At the header's end, before `meta`. */
  actions?: React.ReactNode
  /** Under the body: chips, "Show all", decisions. */
  footer?: React.ReactNode
}) {
  const header = icon || title || actions || meta
  const compact = density === "compact"
  return (
    <section data-slot="chat-card" data-tone={tone} data-density={compact ? "compact" : undefined}
      className={cn(CHAT_CARD_CLASS, compact && "px-[var(--cv-space-3)] py-[var(--cv-space-2)]", TONE[tone].box, className)} {...props}>
      {header ? <header className={cn("flex min-w-0 items-start gap-[var(--cv-space-2)]", CHAT_TEXT_CLASS)}>
        {icon ? <span aria-hidden className={cn(CHAT_ICON_CLASS, "[&_svg]:size-[var(--cv-chat-icon)]", TONE[tone].ink)}>{icon}</span> : null}
        <span data-slot="chat-card-title" className={cn("min-w-0 flex-1 break-words", CHAT_TITLE_CLASS)}>{title}</span>
        {actions ? <span className={cn(CHAT_LINE_END_CLASS, "gap-[var(--cv-space-1)]")}>{actions}</span> : null}
        {meta ? <span title={metaTitle ?? undefined} className={CHAT_LINE_END_CLASS}><span className={cn("tabular-nums", CHAT_META_CLASS)}>{meta}</span></span> : null}
      </header> : null}
      {children ? <div data-slot="chat-card-body" className={cn("min-w-0 break-words", CHAT_TEXT_CLASS, header && "mt-[var(--cv-space-1)]")}>{children}</div> : null}
      {footer ? <div data-slot="chat-card-footer" className={cn("flex min-w-0 flex-wrap items-center gap-[var(--cv-space-2)]", compact ? "mt-[var(--cv-space-1)]" : "mt-[var(--cv-space-2)]")}>{footer}</div> : null}
    </section>
  )
}

/** A small fact under a card's words: a folder, a branch, "3 files". */
function ChatCardChip({ icon, children, className, slot = "chat-card-chip" }: { icon?: React.ReactNode; children: React.ReactNode; className?: string; slot?: string }) {
  return <span data-slot={slot} className={cn("inline-flex max-w-full items-center gap-[var(--cv-space-1)] tabular-nums [&_svg]:size-[var(--cv-icon)]", CHAT_META_CLASS, className)}>
    {icon}<bdi className="min-w-0 truncate">{children}</bdi>
  </span>
}

export { ChatCard, ChatCardChip }
