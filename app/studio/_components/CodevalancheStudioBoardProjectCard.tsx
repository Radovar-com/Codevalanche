"use client"

import type { ReactNode } from "react"
import { CardButton } from "@/components/ui/card"

/** A card's main action and its controls are siblings, never nested buttons. */
export function CodevalancheStudioBoardProjectCard({ variant, testId, title, tone, onOpen, onContextMenu, actions, children }: {
  variant: "tile" | "row"
  /** Another section's card, drawn the same way. */
  testId?: string
  title: string
  tone?: "amber" | "red"
  onOpen: () => void
  onContextMenu?: () => void
  actions: ReactNode
  children: ReactNode
}) {
  return <div className={`cv-board-project-card cv-board-project-card--${variant}`} onContextMenu={onContextMenu ? event => { event.preventDefault(); onContextMenu() } : undefined}>
    <CardButton padding={variant === "tile" ? "none" : "sm"} className={variant === "tile" ? "flex h-full w-full flex-col overflow-hidden" : "grid min-h-12 w-full grid-cols-[26px_minmax(0,1fr)_auto] items-center gap-3 pe-[calc(var(--cv-control-md)*2+var(--cv-space-4))] sm:grid-cols-[26px_minmax(0,1.6fr)_minmax(0,1fr)_minmax(0,1.4fr)]"} data-testid={testId ?? `board-project-${variant}`} data-tone={tone}
      aria-label={title} title={title} onClick={onOpen}>{children}</CardButton>
    <div className="cv-board-project-actions">{actions}</div>
  </div>
}
