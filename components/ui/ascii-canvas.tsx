"use client"
import { useEffect, useRef, useSyncExternalStore, type CSSProperties } from "react"
import { cn } from "@/lib/utils"
import { createAsciiMotionDriver } from "./ascii-canvas-motion.ts"
import { asciiBackingSize, createAsciiCanvasRenderer, type AsciiCanvasVariant } from "./ascii-canvas-renderer.ts"

const subscribeToMotionPreference = (changed: () => void) => {
  const query = window.matchMedia("(prefers-reduced-motion: reduce)")
  query.addEventListener("change", changed)
  return () => query.removeEventListener("change", changed)
}
/** One static server snapshot, with the actual OS preference after hydration. */
export function useAsciiReducedMotion() {
  return useSyncExternalStore(subscribeToMotionPreference, () => window.matchMedia("(prefers-reduced-motion: reduce)").matches, () => true)
}

/** Decorative canvas with one owned, visibility-gated animation chain. */
/** `quietZone` keeps the bottom inline-start corner readable for text laid over a full-strength canvas; a low-opacity backdrop behind a whole surface turns it off so the scene fills the screen. */
export function AsciiCanvas({ variant = "aurora", animated = true, reducedMotion = false, speed = 1, quietZone = true, className, style }: { variant?: AsciiCanvasVariant; animated?: boolean; reducedMotion?: boolean; speed?: number; quietZone?: boolean; className?: string; style?: CSSProperties }) {
  const ref = useRef<HTMLCanvasElement>(null)
  const settings = useRef({ animated, reducedMotion, speed: 1, quietZone })
  settings.current.animated = animated; settings.current.reducedMotion = reducedMotion; settings.current.speed = Math.max(.1, Math.min(1, speed)); settings.current.quietZone = quietZone
  const updateMotion = useRef<(() => void) | null>(null)
  const updateQuietZone = useRef<((enabled: boolean) => void) | null>(null)
  useEffect(() => {
    const canvas = ref.current, host = canvas?.parentElement
    if (!canvas || !host) return
    const context = canvas.getContext("2d")
    if (!context) return
    const renderer = createAsciiCanvasRenderer(context, document.createElement("canvas"), variant)
    renderer.setQuietZone(settings.current.quietZone)
    const media = window.matchMedia("(prefers-reduced-motion: reduce)")
    let width = 0, height = 0, intersecting = false, pointerX = NaN, pointerY = NaN, easedX = NaN, easedY = NaN, rippleX = NaN, rippleY = NaN, rippleAt = -Infinity, clock = 0
    const isStatic = () => media.matches || settings.current.reducedMotion || !settings.current.animated
    const motion = createAsciiMotionDriver({ requestFrame: callback => window.requestAnimationFrame(callback), cancelFrame: id => window.cancelAnimationFrame(id), draw: seconds => {
      if (isStatic() || !Number.isFinite(pointerX)) { easedX = NaN; easedY = NaN }
      else { easedX = Number.isFinite(easedX) ? easedX + (pointerX - easedX) * .18 : pointerX; easedY = Number.isFinite(easedY) ? easedY + (pointerY - easedY) * .18 : pointerY }
      clock = seconds
      renderer.draw(seconds * settings.current.speed, easedX, easedY, rippleX, rippleY, isStatic() ? Infinity : seconds - rippleAt)
    } })
    const visibility = () => motion.setVisible(intersecting && !document.hidden && width > 0 && height > 0)
    const palette = () => { const colors = getComputedStyle(canvas); renderer.setPalette(colors.color, colors.getPropertyValue("--cv-accent").trim() || colors.color); renderer.setDirection(colors.direction === "rtl" ? "rtl" : "ltr"); motion.invalidate() }
    const resize = () => {
      const bounds = host.getBoundingClientRect(); width = Math.min(32768, Math.max(0, bounds.width)); height = Math.min(32768, Math.max(0, bounds.height))
      const backing = asciiBackingSize(width, height, window.devicePixelRatio)
      canvas.width = backing.width; canvas.height = backing.height; context.setTransform(backing.scale, 0, 0, backing.scale, 0, 0)
      renderer.resize(width, height, backing.scale); palette(); visibility(); motion.invalidate()
    }
    const preference = () => { motion.setReducedMotion(isStatic()); visibility() }
    // The backdrop never takes input (pointer-events: none), so it listens on the
    // window and reacts only to pointers inside its own bounds.
    const inside = (event: PointerEvent) => { const bounds = host.getBoundingClientRect(), x = event.clientX - bounds.left, y = event.clientY - bounds.top; return x >= 0 && y >= 0 && x <= bounds.width && y <= bounds.height ? [x, y] as const : null }
    const move = (event: PointerEvent) => { if (isStatic()) return; const at = inside(event); if (!at) { pointerX = NaN; pointerY = NaN; return } pointerX = at[0]; pointerY = at[1] }
    const press = (event: PointerEvent) => { if (isStatic()) return; const at = inside(event); if (!at) return; rippleX = at[0]; rippleY = at[1]; rippleAt = clock }
    const leave = () => { pointerX = NaN; pointerY = NaN }
    const intersection = new IntersectionObserver(entries => { intersecting = entries.some(entry => entry.isIntersecting); visibility() })
    const observer = new ResizeObserver(resize)
    const theme = new MutationObserver(palette)
    intersection.observe(host); observer.observe(host); theme.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style", "data-theme", "dir"] })
    for (let ancestor: HTMLElement | null = host; ancestor && ancestor !== document.documentElement; ancestor = ancestor.parentElement) theme.observe(ancestor, { attributes: true, attributeFilter: ["dir"] })
    document.addEventListener("visibilitychange", visibility); media.addEventListener("change", preference)
    window.addEventListener("pointermove", move, { passive: true }); window.addEventListener("pointerdown", press, { passive: true }); document.documentElement.addEventListener("pointerleave", leave)
    updateMotion.current = preference
    updateQuietZone.current = enabled => { renderer.setQuietZone(enabled); motion.invalidate() }
    preference(); resize()
    return () => {
      updateMotion.current = null; updateQuietZone.current = null
      motion.dispose(); intersection.disconnect(); observer.disconnect(); theme.disconnect()
      document.removeEventListener("visibilitychange", visibility); media.removeEventListener("change", preference)
      window.removeEventListener("pointermove", move); window.removeEventListener("pointerdown", press); document.documentElement.removeEventListener("pointerleave", leave)
      // Release the backing store when a live canvas is replaced or unmounted.
      canvas.width = 0; canvas.height = 0
    }
  }, [variant])
  useEffect(() => { updateMotion.current?.() }, [animated, reducedMotion, speed])
  useEffect(() => { updateQuietZone.current?.(quietZone) }, [quietZone])
  return <canvas ref={ref} aria-hidden="true" data-slot="ascii-canvas" data-variant={variant} data-animated={animated && !reducedMotion ? "true" : "false"} className={cn("pointer-events-none absolute inset-0 h-full w-full select-none text-[var(--cv-fg-muted)]", className)} style={style} />
}
