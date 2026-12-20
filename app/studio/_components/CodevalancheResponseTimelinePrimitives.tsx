"use client"

import type { AriaAttributes, ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { DECISION_SURFACE_ACTIONS_CLASS, DECISION_SURFACE_BODY_CLASS, DecisionButton, DecisionSurface } from "@/components/ui/decision-surface"
import type { CodevalancheResponseTimelineTone } from "./codevalancheResponseTimelineModel"
import { CHAT_ICON_CLASS } from "@/lib/ui/conversation-styles"

/**
 * The icon in front of a timeline row's title (an approval, a recovery, a question): the conversation's icon box
 * one title line tall (CHAT_ICON_CLASS on the title's 14/22 line), so the icon sits on the title's middle the way a
 * ChatCard header's does. Pass the tone's ink with it.
 */
export const TIMELINE_ROW_ICON_CLASS = `cv-decision-inner-icon ${CHAT_ICON_CLASS} text-platform-body leading-[calc(22/14)] [&_svg]:size-[var(--cv-chat-icon)]`

/** The text block and the actions block of a row on a TimelineSurface (see DecisionSurface: they wrap by content). */
export const TIMELINE_ROW_BODY_CLASS = DECISION_SURFACE_BODY_CLASS
export const TIMELINE_ROW_ACTIONS_CLASS = DECISION_SURFACE_ACTIONS_CLASS

export function TimelineSurface({
  children,
  tone,
  stacked,
  align = "start",
}: {
  children: ReactNode
  tone: CodevalancheResponseTimelineTone
  stacked?: boolean
  /**
   * Cross-axis alignment of the row's two sides. `start` is right whenever
   * the left side has a body to hang from the top; a row whose left side is
   * ONE line reads as mis-set against the taller action side, so it asks for
   * `center` instead.
   */
  align?: "start" | "center"
}) {
  return <DecisionSurface tone={tone} stacked={stacked} align={align}>{children}</DecisionSurface>
}

export function TimelineButton({
  children,
  active,
  pressed,
  disabled,
  busy,
  ariaExpanded,
  ariaControls,
  ariaHasPopup,
  testId,
  onClick,
}: {
  children: ReactNode
  active?: boolean
  /** Selection state for question options. */
  pressed?: boolean
  disabled?: boolean
  busy?: boolean
  ariaExpanded?: boolean
  ariaControls?: string
  ariaHasPopup?: AriaAttributes["aria-haspopup"]
  testId?: string
  onClick: () => void
}) {
  const actionProps = { disabled, "aria-busy": busy, "aria-expanded": ariaExpanded, "data-testid": testId, "aria-controls": ariaControls, "aria-haspopup": ariaHasPopup, onClick }
  if (pressed === undefined) {
    return <DecisionButton variant={active ? "default" : "outline"} {...actionProps}>{children}</DecisionButton>
  }
  return (
    <Button
      variant="unstyled"
      size="unstyled"
      type="button"
      aria-pressed={pressed}
      {...actionProps}
      className="cv-decision-option inline-flex h-[var(--cv-control-sm)] shrink-0 items-center gap-1 rounded-full border border-[var(--cv-border-subtle)] px-2 text-platform-caption font-medium leading-[1.5] text-[var(--cv-fg-secondary)] ui-hover-surface"
    >
      {children}
    </Button>
  )
}

export function IconButton({
  children,
  label,
  onClick,
}: {
  children: ReactNode
  label: string
  onClick: () => void
}) {
  return (
    <Button
      variant="unstyled"
      size="unstyled"
      type="button"
      onClick={onClick}
      className="inline-flex size-[var(--cv-control-sm)] shrink-0 items-center justify-center rounded-full text-[var(--cv-fg-muted)] ui-hover-surface hover:text-[var(--codevalanche-neutral-900)]"
      aria-label={label}
      title={label}
    >
      {children}
    </Button>
  )
}

export function getClaimDotClass(status: "verified" | "unverified" | "unknown" | "failed", waived = false) {
  if (waived) return "bg-[var(--cv-warning)]"
  if (status === "verified") return "bg-[var(--cv-success)]"
  if (status === "failed") return "bg-[var(--cv-danger)]"
  if (status === "unknown") return "bg-[var(--cv-warning)]"
  return "bg-[var(--codevalanche-neutral-400)]"
}

// 9 Oct 2026: the file count, English in every language here, moved to the
// rows as `studio.count.files`, a plural key every bundle already carries.
