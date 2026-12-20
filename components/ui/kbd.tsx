import * as React from "react"

import { cn } from "@/lib/utils"

/** One key, drawn as a keycap. The caller passes the localized key name. */
function Kbd({ className, ...props }: React.ComponentProps<"kbd">) {
  return (
    <kbd
      data-slot="kbd"
      className={cn(
        "inline-flex h-[var(--cv-icon-lg)] min-w-[var(--cv-icon-lg)] items-center justify-center rounded-[var(--cv-radius-control)] border border-[var(--cv-border)] bg-[var(--cv-surface)] px-1 font-mono text-platform-caption font-medium text-[var(--cv-fg-secondary)]",
        className,
      )}
      {...props}
    />
  )
}

/** A shortcut: each key a keycap, read as one phrase ("Ctrl K"). */
function KeyCombo({ keys, className }: { keys: readonly string[]; className?: string }) {
  return (
    <span data-slot="key-combo" className={cn("inline-flex items-center gap-1", className)}>
      {/* A plain span cannot carry a name; the phrase is read as text instead. */}
      <span className="sr-only">{keys.join(" ")}</span>
      {keys.map((key, index) => <Kbd key={`${key}-${index}`} aria-hidden="true">{key}</Kbd>)}
    </span>
  )
}

export { Kbd, KeyCombo }
