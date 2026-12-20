"use client"

import { useLayoutEffect, useState, type RefObject } from "react"

/**
 * K4 (Maintainer, 13 Nov 2026): the selected tab takes the tone of the frame zone
 * directly under it, so it reads as flowing into the frame whether it is the
 * first tab (over the sidebar) or the last one (over a task). The zones are the
 * elements that carry `data-cv-frame-zone`; nothing is painted from here but the
 * name of the zone.
 */
export type CodevalancheStudioTabZone = "side" | "lead" | "task"
export const CODEVALANCHE_STUDIO_FRAME_CHANGED_EVENT = "codevalanche:studio-frame-changed"

const ZONES: readonly CodevalancheStudioTabZone[] = ["side", "lead", "task"]

/** The zone whose horizontal span holds `x`; the sidebar's tone when none does (no frame, a hidden zone). */
export function resolveCodevalancheStudioTabZone(x: number, zones: readonly { zone: string; left: number; right: number }[]): CodevalancheStudioTabZone {
  for (const candidate of zones) {
    if (candidate.right <= candidate.left) continue
    if (x >= candidate.left && x < candidate.right && (ZONES as readonly string[]).includes(candidate.zone)) return candidate.zone as CodevalancheStudioTabZone
  }
  return "side"
}

export function useCodevalancheStudioTabZone(barRef: RefObject<HTMLElement | null>, active: string): CodevalancheStudioTabZone {
  const [zone, setZone] = useState<CodevalancheStudioTabZone>("side")
  useLayoutEffect(() => {
    const bar = barRef.current
    if (!bar || typeof ResizeObserver === "undefined") return undefined
    let frame = 0, layout: Element | null = null
    const resize = new ResizeObserver(() => schedule())
    const mutation = new MutationObserver(() => schedule())
    // Each element is observed once: observing again would report it again, and measure again, forever.
    const observed = new WeakSet<Element>()
    const watch = (element: Element) => { if (!observed.has(element)) { observed.add(element); resize.observe(element) } }
    function measure() {
      frame = 0
      const found = document.querySelector("[data-cv-frame]")
      if (found !== layout) {
        layout = found
        mutation.disconnect()
        if (found) mutation.observe(found, { subtree: true, attributes: true, attributeFilter: ["data-cv-frame-zone", "data-mode", "data-sidebar-state"] })
      }
      if (!found) {
        setZone("side")
        return
      }
      watch(found)
      const tab = barRef.current?.querySelector(".cv-tab[data-active]")
      if (tab) watch(tab)
      const zones = Array.from(found.querySelectorAll<HTMLElement>("[data-cv-frame-zone]"), (element) => {
        watch(element)
        const box = element.getBoundingClientRect()
        return { zone: element.dataset.cvFrameZone ?? "", left: box.left, right: box.right }
      })
      if (!tab) return
      const box = tab.getBoundingClientRect()
      setZone(resolveCodevalancheStudioTabZone(box.left + box.width / 2, zones))
    }
    function schedule() { if (!frame) frame = window.requestAnimationFrame(measure) }
    window.addEventListener(CODEVALANCHE_STUDIO_FRAME_CHANGED_EVENT, schedule)
    measure()
    window.addEventListener("resize", schedule)
    const strip = bar.querySelector(".cv-tabs-strip")
    strip?.addEventListener("scroll", schedule, { passive: true })
    return () => {
      window.cancelAnimationFrame(frame)
      resize.disconnect(); mutation.disconnect()
      window.removeEventListener(CODEVALANCHE_STUDIO_FRAME_CHANGED_EVENT, schedule)
      window.removeEventListener("resize", schedule)
      strip?.removeEventListener("scroll", schedule)
    }
  }, [barRef, active])
  return zone
}
