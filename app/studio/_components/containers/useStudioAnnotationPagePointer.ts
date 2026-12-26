"use client"

import { useEffect, useLayoutEffect } from "react"

import type { CodevalanchePreviewInspectorPointer } from "@/lib/codevalanche/workspace/workspacePreviewInspectorProtocol.ts"

/** Where a pointer event of this window is over the page's frame, in the page's own pixels. */
function placeOverPage(event: MouseEvent, page: HTMLIFrameElement) {
  const area = page.getBoundingClientRect()
  const scale = area.width > 0 && page.offsetWidth > 0 ? area.width / page.offsetWidth : 1
  const over = event.target instanceof Element && event.target.contains(page)
    && event.clientX >= area.left && event.clientX < area.right && event.clientY >= area.top && event.clientY < area.bottom
  return { over, scale, x: (event.clientX - area.left) / scale, y: (event.clientY - area.top) / scale }
}

export function isOverStudioAnnotationPage(event: MouseEvent, page: Element | null) {
  return page instanceof HTMLIFrameElement && placeOverPage(event, page).over
}

/**
 * While a page is being marked, this window has the pointer over it and tells
 * the page what it does. So the window itself knows when a person pressed
 * there, and a pick no press led to is not taken for one.
 */
export function useStudioAnnotationPagePointer(input: {
  active: boolean
  readPage: () => HTMLIFrameElement | null
  point: (pointer: CodevalanchePreviewInspectorPointer) => void
}) {
  const { active, point, readPage } = input
  // The frame can be another one after any render.
  useLayoutEffect(() => {
    const page = active ? readPage() : null
    if (!page) return
    page.style.pointerEvents = "none"
    return () => { page.style.pointerEvents = "" }
  })
  useEffect(() => {
    if (!active) return
    let pressing = false
    const place = (event: MouseEvent) => {
      const page = readPage()
      return page ? placeOverPage(event, page) : null
    }
    const tell = (phase: "move" | "down" | "up", at: { x: number; y: number }, event: PointerEvent) =>
      point({ phase, x: at.x, y: at.y, shift: event.shiftKey, alt: event.altKey })
    const onDown = (event: PointerEvent) => {
      const at = place(event)
      if (!at?.over || event.button !== 0) return
      pressing = true
      tell("down", at, event)
    }
    const onMove = (event: PointerEvent) => {
      const at = place(event)
      if (at && (pressing || at.over)) tell("move", at, event)
    }
    const onUp = (event: PointerEvent) => {
      if (!pressing) return
      pressing = false
      const at = place(event)
      if (at) tell("up", at, event)
    }
    // The keyboard stays where the person writes.
    const onMouseDown = (event: MouseEvent) => { if (place(event)?.over) event.preventDefault() }
    const onWheel = (event: WheelEvent) => {
      const at = place(event)
      if (!at?.over || event.ctrlKey) return
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1
      event.preventDefault()
      point({ phase: "wheel", x: at.x, y: at.y, deltaX: event.deltaX * unit / at.scale, deltaY: event.deltaY * unit / at.scale })
    }
    document.addEventListener("pointerdown", onDown, true)
    document.addEventListener("pointermove", onMove, true)
    document.addEventListener("pointerup", onUp, true)
    document.addEventListener("pointercancel", onUp, true)
    document.addEventListener("mousedown", onMouseDown, true)
    document.addEventListener("wheel", onWheel, { capture: true, passive: false })
    return () => {
      document.removeEventListener("pointerdown", onDown, true)
      document.removeEventListener("pointermove", onMove, true)
      document.removeEventListener("pointerup", onUp, true)
      document.removeEventListener("pointercancel", onUp, true)
      document.removeEventListener("mousedown", onMouseDown, true)
      document.removeEventListener("wheel", onWheel, true)
    }
  }, [active, point, readPage])
}
