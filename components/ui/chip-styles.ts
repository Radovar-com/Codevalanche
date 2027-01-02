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

/**
 * A page tab, as in a web browser: no outline, tabs share the row and narrow
 * together before the row scrolls. The page in use stands on its own surface;
 * a hairline (`cv-page-tab`, ui-library.css) parts two resting neighbours.
 */
export function pageTabFaceClassName(selected: boolean) {
  return cn(
    "cv-page-tab group relative flex h-[var(--cv-control-md)] w-52 min-w-28 shrink items-center rounded-[var(--cv-radius-control)] text-platform-caption",
    selected
      ? "bg-[var(--cv-surface-hover)] font-medium text-[var(--cv-fg)]"
      : "ui-hover-surface text-[var(--cv-fg-secondary)]",
  )
}
