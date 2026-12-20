"use client"

import { useSyncExternalStore } from "react"

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)"

function getMotionQuery(): MediaQueryList | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return null
  try {
    return window.matchMedia(REDUCED_MOTION_QUERY)
  } catch {
    return null
  }
}

function subscribe(onChange: () => void): () => void {
  const query = getMotionQuery()
  query?.addEventListener("change", onChange)
  if (typeof window !== "undefined") window.addEventListener("codevalanche-motion-preference", onChange)
  return () => {
    query?.removeEventListener("change", onChange)
    if (typeof window !== "undefined") window.removeEventListener("codevalanche-motion-preference", onChange)
  }
}

function getSnapshot(): boolean {
  return getMotionQuery()?.matches === true
    || (typeof document !== "undefined" && document.documentElement.getAttribute("data-reduce-motion") === "true")
}

// Render a static frame during SSR and hydration; the browser preference takes
// over after hydration without an initial decorative animation loop.
function getServerSnapshot(): boolean {
  return true
}

export function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
}
