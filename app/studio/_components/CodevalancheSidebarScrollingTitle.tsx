"use client"

import { useEffect, useRef } from "react"
import { usePrefersReducedMotion } from "@/hooks/use-prefers-reduced-motion"

/** One compositor animation for the interacted row, never a React frame loop. */
export function CodevalancheSidebarScrollingTitle({ text }: { readonly text: string }) {
  const reducedMotion = usePrefersReducedMotion()
  const viewport = useRef<HTMLSpanElement>(null)
  const track = useRef<HTMLSpanElement>(null)

  useEffect(() => {
    const box = viewport.current
    const line = track.current
    const row = box?.closest("a,button")
    if (!box || !line || !row) return
    let hovered = false
    let focused = false
    let animation: Animation | undefined
    let observer: ResizeObserver | undefined
    const stop = () => {
      animation?.cancel()
      animation = undefined
      line.style.width = ""
      box.style.maskImage = ""
    }
    const update = () => {
      stop()
      box.title = reducedMotion ? text : ""
      if ((!hovered && !focused) || reducedMotion || document.hidden) return
      const distance = line.scrollWidth - box.clientWidth
      if (distance <= 1) return
      line.style.width = "max-content"
      const rtl = getComputedStyle(line).direction === "rtl"
      const direction = rtl ? 1 : -1
      box.style.maskImage = "linear-gradient(to right, transparent, black 8px, black calc(100% - 8px), transparent)"
      const travel = Math.max(1200, distance / 26 * 1000)
      const duration = travel * 2 + 1800
      const end = `translateX(${direction * distance}px)`
      animation = line.animate([
        { transform: "translateX(0)", offset: 0 },
        { transform: "translateX(0)", offset: 600 / duration },
        { transform: end, offset: (600 + travel) / duration },
        { transform: end, offset: (1800 + travel) / duration },
        { transform: "translateX(0)", offset: 1 },
      ], { duration, iterations: Infinity, easing: "linear" })
    }
    const interaction = () => {
      observer?.disconnect()
      observer = undefined
      update()
      if (hovered || focused) {
        observer = new ResizeObserver(update)
        observer.observe(box)
      }
    }
    const enter = (event: Event) => {
      if ((event as PointerEvent).pointerType === "touch") return
      hovered = true
      interaction()
    }
    const leave = () => { hovered = false; interaction() }
    const focus = () => { focused = row.matches(":focus-visible"); interaction() }
    const blur = () => { focused = false; interaction() }
    row.addEventListener("pointerenter", enter)
    row.addEventListener("pointerleave", leave)
    row.addEventListener("focusin", focus)
    row.addEventListener("focusout", blur)
    document.addEventListener("visibilitychange", update)
    document.fonts?.addEventListener("loadingdone", update)
    update()
    return () => {
      stop()
      observer?.disconnect()
      row.removeEventListener("pointerenter", enter)
      row.removeEventListener("pointerleave", leave)
      row.removeEventListener("focusin", focus)
      row.removeEventListener("focusout", blur)
      document.removeEventListener("visibilitychange", update)
      document.fonts?.removeEventListener("loadingdone", update)
    }
  }, [text, reducedMotion])

  // The title's own direction, so a cut takes its end, never its beginning; a short one stays on the interface's side.
  return (
    <span ref={viewport} data-sidebar-scrolling-title className="block min-w-0 flex-1 overflow-hidden">
      <span ref={track} data-sidebar-title-track dir="auto" className="block truncate [text-align:-webkit-match-parent]">{text}</span>
    </span>
  )
}
