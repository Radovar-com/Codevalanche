"use client"

import { cn } from "@/lib/utils"

/**
 * Where the dragged sidebar row will land: a line on the edge of the row under
 * the pointer.
 *
 * Reordering has no handle. The whole row is the drag source (see
 * `useCodevalancheStudioSidebarManualOrder`): press a project or conversation
 * row and move past a few pixels to drag it, and a plain click still opens it.
 * Keyboard users move the focused row with Alt+ArrowUp / Alt+ArrowDown, which
 * the row announces through `aria-keyshortcuts`.
 */
export function CodevalancheStudioSidebarDropIndicator(input: { position: "before" | "after" }) {
  return (
    <span
      aria-hidden
      data-testid="sidebar-reorder-drop-indicator"
      className={cn(
        "pointer-events-none absolute inset-x-1 z-20 h-0.5 rounded-full bg-[var(--codevalanche-teal)]",
        input.position === "before" ? "-top-px" : "-bottom-px",
      )}
    />
  )
}
