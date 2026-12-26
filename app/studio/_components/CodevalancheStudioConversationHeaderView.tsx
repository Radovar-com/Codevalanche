"use client"
import type { ReactNode } from "react"

/** Canonical EXE chat header chrome. Surfaces supply only real action slots. */
export function CodevalancheStudioConversationHeaderView(input: {
  title: string
  /** In place of the plain title, e.g. the conversation picker (SPEC-DECISIONS §4); `title` then names nothing on screen. */
  titleSlot?: ReactNode
  titleActions?: ReactNode
  /** Before the title: the way back to the project's Coordinator. */
  leading?: ReactNode
  controls?: ReactNode
  children?: ReactNode
}) {
  // The 40 px header holds one row. Banners and the Commit & PR bar sit under it as their own rows: inside
  // the fixed box they overflowed, and the message list painted over them (1.1.72.25, 22 Nov 2026).
  return <>
  <div data-conversation-header className="box-border h-10 min-h-10 shrink-0 border-b border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-4">
    <div className="flex h-full items-center justify-between gap-3">
      <div className="flex min-w-0 items-center gap-2">
        {input.leading}
        {input.titleSlot ?? <h1 className="min-w-0 truncate text-platform-label font-semibold tracking-[var(--cv-tracking-heading)] text-[var(--codevalanche-neutral-900)]">{input.title}</h1>}
        {input.titleActions}
      </div>
      <div className="flex shrink-0 items-center gap-1">{input.controls}</div>
    </div>
  </div>
  {input.children ? <div data-conversation-header-rows className="shrink-0 bg-[var(--cv-surface)] px-4">{input.children}</div> : null}
  </>
}
