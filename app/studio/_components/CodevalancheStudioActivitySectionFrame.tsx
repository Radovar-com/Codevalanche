"use client"

import type { ReactNode } from "react"

/**
 * The labelled frame every Activity overlay module renders inside.
 *
 * Extracted so a module can own its own frame. That matters for the contextual
 * rule: while the frame lived in the parent, the parent had to decide whether a
 * module had anything to show BEFORE the module had loaded anything — which is
 * why "Pull request" spent a header and a border on a workspace with no remote.
 * A module that renders its own frame can answer "nothing to show" by rendering
 * nothing, header included.
 */
export function CodevalancheStudioActivityLabeledSection(input: {
  label: string
  headerAction?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="mt-2 border-t border-[var(--cv-border-subtle)]/75 pt-2">
      {input.headerAction ? (
        <div className="flex items-center justify-between gap-2 pe-2">
          <p className="px-2 pt-0.5 pb-1 text-[10.5px] font-semibold uppercase tracking-[0.045em] text-[var(--cv-fg-muted)]">{input.label}</p>
          {input.headerAction}
        </div>
      ) : (
        <p className="px-2 pt-0.5 pb-1 text-[10.5px] font-semibold uppercase tracking-[0.045em] text-[var(--cv-fg-muted)]">{input.label}</p>
      )}
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)]">{input.children}</div>
    </section>
  )
}
