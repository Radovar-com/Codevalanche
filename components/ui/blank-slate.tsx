import * as React from "react"

import { cn } from "@/lib/utils"

/**
 * What a whole page or board shows when it has nothing yet (Projects, Tasks,
 * Missions, Automations): an icon, one line that names what will appear here,
 * an optional sentence, and at most one action (a library Button). Rises in
 * once; never a spinner, never a fake row. For one quiet line inside a panel
 * use EmptyState from screen-states.
 */
function BlankSlate({ icon, title, description, action, size = "md", align = "center", className }: {
  icon?: React.ReactNode
  title: React.ReactNode
  description?: React.ReactNode
  action?: React.ReactNode
  size?: "sm" | "md"
  /** "start" stands where the first item of a list would: a section's own empty list. It does not rise in. */
  align?: "center" | "start"
  className?: string
}) {
  return (
    <div
      data-slot="blank-slate"
      className={cn(
        "flex flex-col",
        align === "start" ? "max-w-prose items-start gap-3" : ["cv-rise-in mx-auto max-w-sm items-center text-center", size === "sm" ? "gap-2 py-6" : "gap-3 py-8"],
        className,
      )}
    >
      {icon ? (
        <span aria-hidden="true" className={cn(
          "grid place-items-center rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] text-[var(--cv-fg-muted)] shadow-[var(--cv-elevation-raised)] [&_svg]:size-[var(--cv-icon-lg)]",
          size === "sm" ? "size-[var(--cv-control-md)]" : "size-[var(--cv-control-lg)]",
        )}>{icon}</span>
      ) : null}
      <div className="grid gap-1">
        <p className={cn("font-semibold text-[var(--cv-fg)]", size === "sm" ? "text-platform-label" : "text-platform-body")}>{title}</p>
        {description ? <p className="text-platform-caption text-[var(--cv-fg-muted)]">{description}</p> : null}
      </div>
      {action ? <div className={cn("mt-1 flex flex-wrap gap-2", align === "center" && "justify-center")}>{action}</div> : null}
    </div>
  )
}

export { BlankSlate }
