"use client"

import { useLayoutEffect, useRef, type RefObject } from "react"

/**
 * Moves one shared highlight to the active item of a row (segmented control,
 * tabs, chips) instead of repainting a background on the item itself.
 *
 * Writes the active item's box into CSS variables on the indicator element, so
 * no React render runs while it moves; the CSS in app/styles/ui-library.css
 * owns the travel (spring) and reduced motion. The first placement and every
 * resize land without travel. Until it has measured, `data-indicator-ready` is
 * absent and the active item keeps its own background, so nothing flashes.
 */
export function useSlidingIndicator<T extends HTMLElement>(activeKey: string | null | undefined): {
  trackRef: RefObject<T | null>
  indicatorRef: RefObject<HTMLSpanElement | null>
} {
  const trackRef = useRef<T | null>(null)
  const indicatorRef = useRef<HTMLSpanElement | null>(null)
  const placedRef = useRef(false)

  useLayoutEffect(() => {
    const track = trackRef.current
    const indicator = indicatorRef.current
    if (!track || !indicator) return

    const place = (instant: boolean) => {
      const active = track.querySelector<HTMLElement>("[data-indicator-active]")
      if (!active) {
        track.removeAttribute("data-indicator-ready")
        return
      }
      if (instant) indicator.setAttribute("data-instant", "")
      indicator.style.setProperty("--cv-indicator-x", `${active.offsetLeft}px`)
      indicator.style.setProperty("--cv-indicator-y", `${active.offsetTop}px`)
      indicator.style.setProperty("--cv-indicator-w", `${active.offsetWidth}px`)
      indicator.style.setProperty("--cv-indicator-h", `${active.offsetHeight}px`)
      track.setAttribute("data-indicator-ready", "")
      if (instant) {
        // Commit the jump, then give travel back for the next change.
        void indicator.offsetWidth
        indicator.removeAttribute("data-instant")
      }
    }

    place(!placedRef.current)
    placedRef.current = true

    // A ResizeObserver reports once on observe; that first report is the box
    // just placed, and acting on it would cut the travel that just started.
    let initialReport = true
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
      if (initialReport) {
        initialReport = false
        return
      }
      place(true)
    })
    resize?.observe(track)
    let direction = getComputedStyle(track).direction
    const directions = typeof MutationObserver === "undefined" ? null : new MutationObserver(() => {
      const next = getComputedStyle(track).direction
      if (next === direction) return
      direction = next
      place(true)
    })
    for (let ancestor: HTMLElement | null = track; ancestor; ancestor = ancestor.parentElement) {
      directions?.observe(ancestor, { attributes: true, attributeFilter: ["dir"] })
    }
    return () => {
      resize?.disconnect()
      directions?.disconnect()
    }
  }, [activeKey])

  return { trackRef, indicatorRef }
}
