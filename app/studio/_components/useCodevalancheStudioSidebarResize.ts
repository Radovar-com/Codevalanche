"use client"

import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react"
import { announceCodevalancheDurableRendererPreference } from "../../../lib/ui/codevalancheDurableRendererPreferenceEvents.ts"
import { readCodevalancheTextDirection, resolveCodevalancheLogicalStartWidth } from "./codevalancheStudioDirection"

const CODEVALANCHE_STUDIO_SIDEBAR_DEFAULT_WIDTH = 320
export const CODEVALANCHE_STUDIO_SIDEBAR_MIN_WIDTH = 224
/** The collapsed flag. Also written by app/studio/error.tsx, which renders without the Studio shell. */
export const CODEVALANCHE_STUDIO_SIDEBAR_COLLAPSED_STORAGE_KEY = "codevalanche-studio:sidebar-collapsed"
const CODEVALANCHE_STUDIO_CONTENT_MIN_WIDTH = 320
const CODEVALANCHE_STUDIO_SIDEBAR_FALLBACK_MAX_WIDTH = 480
/**
 * Owner, 16 Nov 2026 (1.1.69.7): the width the left bar was dragged to comes back
 * exactly after a restart. Every boot has a new origin, so it is one of the durable
 * renderer preferences (`STUDIO_DURABLE_RENDERER_PREFERENCE_KEYS`): kept when a drag
 * ends, announced, and put back into `localStorage` before the page reads it.
 */
const CODEVALANCHE_STUDIO_SIDEBAR_WIDTH_STORAGE_KEY = "codevalanche-studio:sidebar-width:v1"
const CODEVALANCHE_STUDIO_SIDEBAR_KEPT_MAX_WIDTH = 4096

function readKeptSidebarWidth(): number | null {
  try {
    const raw = window.localStorage.getItem(CODEVALANCHE_STUDIO_SIDEBAR_WIDTH_STORAGE_KEY)
    const width = raw && /^\d{1,5}$/u.test(raw) ? Number(raw) : NaN
    return width >= CODEVALANCHE_STUDIO_SIDEBAR_MIN_WIDTH && width <= CODEVALANCHE_STUDIO_SIDEBAR_KEPT_MAX_WIDTH ? width : null
  } catch { return null }
}

function keepSidebarWidth(width: number) {
  const value = String(Math.round(width))
  try { window.localStorage.setItem(CODEVALANCHE_STUDIO_SIDEBAR_WIDTH_STORAGE_KEY, value) } catch { /* This boot still draws it. */ }
  announceCodevalancheDurableRendererPreference(CODEVALANCHE_STUDIO_SIDEBAR_WIDTH_STORAGE_KEY, value)
}

export function useCodevalancheStudioSidebarResize() {
  const [sidebarWidth, setSidebarWidth] = useState(CODEVALANCHE_STUDIO_SIDEBAR_DEFAULT_WIDTH)
  // The width the last drag event set, read when the drag ends (a commit can still be pending then).
  const widthRef = useRef(sidebarWidth)
  // Before paint, after hydration: the server render and the first client render agree on the default.
  // The kept width is drawn as it was set; only the drag itself bounds a width by this window.
  useLayoutEffect(() => {
    const kept = readKeptSidebarWidth()
    if (kept !== null) setSidebarWidth(widthRef.current = kept)
  }, [])
  const [isResizingSidebar, setIsResizingSidebar] = useState(false)
  const drag = useRef<{pointerId:number; cursor:string; userSelect:string} | null>(null)
  useEffect(() => () => {
    const active = drag.current
    if (!active) return
    document.body.style.cursor = active.cursor
    document.body.style.userSelect = active.userSelect
    drag.current = null
  }, [])
  function clampSidebarWidth(nextWidth: number) {
    const maxWidth = getSidebarMaxWidth()
    return Math.min(Math.max(CODEVALANCHE_STUDIO_SIDEBAR_MIN_WIDTH, nextWidth), maxWidth)
  }

  function getSidebarMaxWidth() {
    if (typeof window === "undefined") return CODEVALANCHE_STUDIO_SIDEBAR_FALLBACK_MAX_WIDTH
    const halfViewport = Math.round(window.innerWidth * 0.5)
    const contentBound = window.innerWidth - CODEVALANCHE_STUDIO_CONTENT_MIN_WIDTH
    return Math.max(
      CODEVALANCHE_STUDIO_SIDEBAR_MIN_WIDTH,
      Math.min(halfViewport, Math.max(CODEVALANCHE_STUDIO_SIDEBAR_MIN_WIDTH, contentBound)),
    )
  }

  function handleSidebarResizePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (drag.current) return
    drag.current = {pointerId:event.pointerId, cursor:document.body.style.cursor, userSelect:document.body.style.userSelect}
    setIsResizingSidebar(true)
    event.currentTarget.setPointerCapture(event.pointerId)
    setSidebarWidth(widthRef.current = clampSidebarWidth(resolveCodevalancheLogicalStartWidth({
      clientX: event.clientX,
      viewportWidth: window.innerWidth,
      direction: readCodevalancheTextDirection(event.currentTarget),
    })))
    document.body.style.cursor = "ew-resize"
    document.body.style.userSelect = "none"
  }

  function handleSidebarResizePointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (drag.current?.pointerId !== event.pointerId) return
    setSidebarWidth(widthRef.current = clampSidebarWidth(resolveCodevalancheLogicalStartWidth({
      clientX: event.clientX,
      viewportWidth: window.innerWidth,
      direction: readCodevalancheTextDirection(event.currentTarget),
    })))
  }

  function handleSidebarResizePointerEnd(event: ReactPointerEvent<HTMLDivElement>) {
    const active = drag.current
    if (!active || active.pointerId !== event.pointerId) return
    drag.current = null
    setIsResizingSidebar(false)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    document.body.style.cursor = active.cursor
    document.body.style.userSelect = active.userSelect
    keepSidebarWidth(widthRef.current)
  }

  return { sidebarWidth, isResizingSidebar, getSidebarMaxWidth, handleSidebarResizePointerDown, handleSidebarResizePointerMove, handleSidebarResizePointerEnd }
}
