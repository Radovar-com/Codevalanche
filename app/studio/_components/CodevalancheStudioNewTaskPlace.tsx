import type { ReactNode } from "react"

export function CodevalancheStudioNewTaskPlace({ children }: { children: ReactNode }) {
  return (
    <div
      data-testid="codevalanche-composer-project-shelf"
      className="relative z-0 mx-4 -mb-3 flex min-w-0 items-center gap-1 rounded-t-2xl border border-b-0 border-[var(--cv-border-subtle)] bg-[var(--codevalanche-composer-shelf-bg)] px-2 pb-4 pt-1"
    >
      {children}
    </div>
  )
}
