import * as React from "react"

import { cn } from "@/lib/utils"

export type IconTileTone = "neutral" | "accent" | "success" | "warning" | "danger" | "info" | "merge"
type IconTileSize = "sm" | "md" | "lg"

/*
 * Each tone is one token, used three ways: a wash for the ground, a stronger
 * mix for the edge, and the ink itself. A tile therefore follows the theme
 * with no second table to keep in step.
 */
const TONE_INK: Record<IconTileTone, string> = {
  neutral: "var(--cv-fg-secondary)",
  accent: "var(--cv-accent)",
  success: "var(--cv-success)",
  warning: "var(--cv-warning)",
  danger: "var(--cv-danger)",
  info: "var(--cv-info)",
  merge: "var(--ui-merge)",
}

const SIZE_CLASS: Record<IconTileSize, string> = {
  sm: "size-[var(--cv-control-sm)] rounded-[var(--cv-radius-control)] [&>svg]:size-[var(--cv-icon)]",
  md: "size-[var(--cv-control-md)] rounded-[var(--cv-radius-control)] [&>svg]:size-[var(--cv-icon)]",
  lg: "size-[var(--cv-control-lg)] rounded-[var(--cv-radius-panel)] [&>svg]:size-[var(--cv-icon-lg)]",
}

/**
 * A small coloured square that holds one icon: the mark in front of a row, a
 * choice or a fact ("Your code stays with you"). The tone says what kind of
 * thing the row is, never whether it succeeded — a result is a `StatusPill`,
 * which carries words. The tile is decorative, so it is hidden from screen
 * readers; the row's own text is the name.
 */
function IconTile({ tone = "accent", size = "md", className, style, children, ...props }: React.ComponentProps<"span"> & {
  tone?: IconTileTone
  size?: IconTileSize
}) {
  return (
    <span
      data-slot="icon-tile"
      data-tone={tone}
      aria-hidden="true"
      className={cn(
        "inline-grid shrink-0 place-items-center border",
        "bg-[color-mix(in_srgb,var(--cv-icon-tile-ink)_14%,transparent)] border-[color-mix(in_srgb,var(--cv-icon-tile-ink)_32%,transparent)] text-[var(--cv-icon-tile-ink)]",
        SIZE_CLASS[size],
        className,
      )}
      style={{ "--cv-icon-tile-ink": TONE_INK[tone], ...style } as React.CSSProperties}
      {...props}
    >
      {children}
    </span>
  )
}

export { IconTile }
