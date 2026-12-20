"use client"
import * as React from "react"

import { cn } from "@/lib/utils"
import { PLATFORM_FOCUS_RING_CLASS } from "@/lib/ui/interaction-styles"
import { DisclosureChevron } from "./disclosure-chevron"

/**
 * The one way a conversation says "there is more here": the words, then the
 * library chevron, which turns down while open. Clamped words ("Show all"),
 * a long list ("Show 40 earlier messages"), folded code, a trace: all the
 * same button, so opening and closing looks and moves the same everywhere.
 * Omit the visible label and pass `aria-label` for a chevron-only button.
 * The caller owns what opens and passes the label for the current state.
 */
function ShowMore({ open, className, children, type = "button", ...props }: Omit<React.ComponentProps<"button">, "aria-expanded"> & { open: boolean }) {
  return (
    <button type={type} data-slot="show-more" aria-expanded={open} className={cn(
      "cv-control ui-hover-surface inline-flex h-[var(--cv-control-sm)] max-w-full items-center gap-[var(--cv-space-1)] rounded-[var(--cv-radius-control)] text-platform-caption font-medium leading-[1.5] text-[var(--cv-fg-muted)] outline-none disabled:pointer-events-none disabled:opacity-50",
      PLATFORM_FOCUS_RING_CLASS, children == null && "w-[var(--cv-control-sm)] justify-center", className)} {...props}>
      {children != null ? <span className="min-w-0 truncate">{children}</span> : null}
      <DisclosureChevron open={open} size="sm" />
    </button>
  )
}

/** Keeps the contents in the layout while closing so the same motion runs in both directions. */
function GrowIn({ open = true, children, className, id }: { open?: boolean; children: React.ReactNode; className?: string; id?: string }) {
  const [shown, setShown] = React.useState(false)
  React.useEffect(() => {
    if (!open) { setShown(false); return }
    const frame = requestAnimationFrame(() => setShown(true))
    return () => cancelAnimationFrame(frame)
  }, [open])
  return (
    <div id={id} className={cn("cv-grow", className)} data-open={open && shown ? "" : undefined} inert={!open}>
      <div>{children}</div>
    </div>
  )
}

/**
 * Words clamped to a few lines with ShowMore under them, shown only when the
 * words do not fit. Used by every card that quotes someone (FromBox) and by
 * a long line (a message sent to an agent).
 */
function useClampedText<T extends HTMLElement = HTMLDivElement>(open: boolean, dependency: unknown) {
  const ref = React.useRef<T>(null)
  const [overflows, setOverflows] = React.useState(false)
  React.useLayoutEffect(() => {
    const element = ref.current
    if (!element || open) return
    // An entrance motion moves the words a pixel or two while it runs, which
    // reads as overflow without changing the box, so no resize follows to
    // correct it: measure again when the motion ends, and ask for more than
    // a sliver before offering "show all".
    const measure = () => setOverflows(element.scrollHeight > element.clientHeight + 4)
    measure()
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure)
    observer?.observe(element)
    element.addEventListener("animationend", measure)
    element.addEventListener("transitionend", measure)
    return () => {
      observer?.disconnect()
      element.removeEventListener("animationend", measure)
      element.removeEventListener("transitionend", measure)
    }
  }, [open, dependency])
  return { ref, overflows }
}

export { GrowIn, ShowMore, useClampedText }
