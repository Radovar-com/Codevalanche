import { cn } from "@/lib/utils"

export const CHIP_TRACK_GAP_CLASS = "gap-2"

/** The same capsule face for a filter chip or a pane tab. */
export function chipFaceClassName(selected: boolean) {
  return cn(
    "relative inline-flex h-[var(--cv-control-sm)] items-center gap-1 rounded-[var(--cv-radius-pill)] border px-3 text-platform-caption font-medium",
    selected
      ? "border-[color-mix(in_srgb,var(--cv-accent)_35%,transparent)] bg-[var(--cv-accent-subtle)] text-[var(--cv-accent)]"
      : "ui-hover-card border-[var(--cv-border-subtle)] text-[var(--cv-fg-secondary)]",
  )
}
