"use client"

import { cn } from "@/lib/utils"
import { PLATFORM_FOCUS_RING_CLASS } from "@/lib/ui/interaction-styles"

type ReactionOption = {
  id: string
  emoji: string
  /** Said by screen readers and on hover. */
  label: string
  selected?: boolean
}

const CELL_CLASS = "cv-control cv-press inline-grid place-items-center outline-none"

/** A short row of emoji to choose from, the chosen ones filled. Goes inside an `AnchoredPopover`. */
export function ReactionPicker({ options, onPick }: { options: readonly ReactionOption[]; onPick: (id: string) => void }) {
  return (
    <div data-slot="reaction-picker" className="flex items-center gap-[var(--cv-space-1)] p-[var(--cv-space-1)]">
      {options.map(option => (
        <button
          key={option.id}
          type="button"
          aria-pressed={option.selected === true}
          aria-label={option.label}
          title={option.label}
          data-reaction={option.id}
          onClick={() => onPick(option.id)}
          className={cn(CELL_CLASS, PLATFORM_FOCUS_RING_CLASS,
            "size-[var(--cv-control-sm)] rounded-[var(--cv-radius-pill)] text-platform-body leading-none",
            option.selected ? "bg-[var(--cv-accent-subtle)]" : "ui-hover-surface")}
        >
          <span aria-hidden="true">{option.emoji}</span>
        </button>
      ))}
    </div>
  )
}

/** The emoji already under a message. One with `onRemove` is the reader's own: a click takes it back. */
export function ReactionChips({ reactions, align = "start", className }: {
  reactions: readonly (ReactionOption & { onRemove?: () => void })[]
  align?: "start" | "end"
  className?: string
}) {
  if (!reactions.length) return null
  return (
    <div data-slot="reaction-chips" className={cn("flex flex-wrap gap-[var(--cv-space-1)]", align === "end" ? "justify-end" : "justify-start", className)}>
      {reactions.map(reaction => {
        const face = cn("cv-reaction inline-grid h-[var(--cv-space-6)] place-items-center rounded-[var(--cv-radius-pill)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] px-2 text-platform-caption leading-none")
        return reaction.onRemove ? (
          <button key={reaction.id} type="button" aria-pressed="true" aria-label={reaction.label} title={reaction.label} data-reaction={reaction.id}
            onClick={reaction.onRemove} className={cn(face, "cv-control cv-press ui-hover-card outline-none", PLATFORM_FOCUS_RING_CLASS)}>
            <span aria-hidden="true">{reaction.emoji}</span>
          </button>
        ) : (
          <span key={reaction.id} role="img" aria-label={reaction.label} title={reaction.label} data-reaction={reaction.id} className={face}>{reaction.emoji}</span>
        )
      })}
    </div>
  )
}
