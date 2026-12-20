import * as React from "react"

import { cn } from "@/lib/utils"
import { CHAT_META_CLASS } from "@/lib/ui/conversation-styles"
import type { EventLineTone } from "@/components/ui/event-line"
import { ChatCard } from "./chat-card"

const ICON_TONE: Record<EventLineTone, string> = {
  neutral: "text-[var(--cv-fg-muted)]",
  success: "text-[var(--cv-success)]",
  warning: "text-[var(--cv-warning)]",
  danger: "text-[var(--cv-danger)]",
  merge: "text-[var(--ui-merge)]",
}

/**
 * What happened while you were away, in a few rows instead of a line per event
 * (SPEC-SINCRONIZARE S6 "Cât ai fost plecat"): a header with its icon, title and
 * since when, then one row per kind of thing, each with its toned icon. The
 * caller leaves it out when nothing happened.
 */
function DigestCard({ icon, title, aside, children, ...props }: Omit<React.ComponentProps<"section">, "title"> & {
  icon: React.ReactNode
  title: React.ReactNode
  /** At the header's end: "since 23:10". */
  aside?: React.ReactNode
}) {
  return (
    <ChatCard data-slot="digest-card" density="compact" icon={icon} title={title} meta={aside} {...props}>
      <ul className="divide-y divide-[var(--cv-border-subtle)]">{children}</ul>
    </ChatCard>
  )
}

/** One row: a toned icon, then the sentence (names inside it as pills). */
function DigestCardRow({ icon, tone = "neutral", className, children, ...props }: React.ComponentProps<"li"> & { icon: React.ReactNode; tone?: EventLineTone }) {
  return (
    <li data-slot="digest-card-row" data-tone={tone} className={cn("flex min-h-[var(--cv-control-sm)] min-w-0 items-center gap-[var(--cv-space-2)] py-[var(--cv-space-1)]", CHAT_META_CLASS, className)} {...props}>
      <span aria-hidden className={cn("flex shrink-0 [&_svg]:size-[var(--cv-icon)]", ICON_TONE[tone])}>{icon}</span>
      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-2">{children}</span>
    </li>
  )
}

export { DigestCard, DigestCardRow }
