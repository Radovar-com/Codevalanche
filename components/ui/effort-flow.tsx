"use client"

import { useEffect, useRef } from "react"
import { usePrefersReducedMotion } from "@/hooks/use-prefers-reduced-motion"
import { cn } from "@/lib/utils"
import { createAsciiMotionDriver } from "./ascii-canvas-motion.ts"
import { createEffortFlowRenderer, type EffortFlowStop, type EffortFlowTarget } from "./effort-flow-renderer.ts"

const STOP_COUNT = 5
const STOP_PARTS = ["tail", "middle", "head", "light"] as const
/** Every frame of a 60 Hz screen; a faster screen is held near 60 as well. */
const FRAME_INTERVAL_MS = 12

function readStops(style: CSSStyleDeclaration): EffortFlowStop[] {
  const channel = (hex: string, at: number) => Number.parseInt(hex.slice(at, at + 2), 16) || 0
  const read = (stop: number, part: string) => {
    const hex = style.getPropertyValue(`--cv-effort-${stop}-${part}`).trim()
    return [channel(hex, 1), channel(hex, 3), channel(hex, 5)] as const
  }
  return Array.from({ length: STOP_COUNT }, (_, stop) => {
    const [tail, middle, head, light] = STOP_PARTS.map((part) => read(stop, part))
    return [tail!, middle!, head!, light!] as const
  })
}

/**
 * The stream inside an effort rail, decorative. It runs only while it is on
 * screen, in a visible window, with motion allowed; otherwise it is one still
 * frame. Its parent is the rail's own box, the canvas adds the bleed.
 */
export function EffortFlow({ energy, filled, fast, endless, className }: EffortFlowTarget & { className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null)
  const still = usePrefersReducedMotion()
  const flow = useRef<{ update: (target: EffortFlowTarget, still: boolean) => void } | null>(null)

  useEffect(() => {
    const canvas = ref.current, context = canvas?.getContext("2d")
    if (!canvas || !context) return
    const renderer = createEffortFlowRenderer(context)
    let reduced = true, last = 0
    const motion = createAsciiMotionDriver({
      requestFrame: (callback) => window.requestAnimationFrame(callback),
      cancelFrame: (id) => window.cancelAnimationFrame(id),
      frameInterval: FRAME_INTERVAL_MS,
      draw: (seconds) => { renderer.draw(seconds - last, reduced); last = seconds },
    })
    const visibility = () => motion.setVisible(!document.hidden && canvas.clientWidth > 0)
    const resize = () => {
      const width = canvas.clientWidth, height = canvas.clientHeight, style = getComputedStyle(canvas)
      // The Studio's text size zooms the page; the drawing keeps the screen's own pixels.
      const zoom = width > 0 ? canvas.getBoundingClientRect().width / width : 1
      const scale = Math.min(3, Math.max(1, window.devicePixelRatio * zoom))
      canvas.width = Math.round(width * scale); canvas.height = Math.round(height * scale)
      renderer.resize(width, height, scale)
      renderer.setStops(readStops(style)); renderer.setDirection(style.direction === "rtl" ? "rtl" : "ltr")
      visibility(); motion.invalidate()
    }
    const observer = new ResizeObserver(resize)
    observer.observe(canvas)
    document.addEventListener("visibilitychange", visibility)
    resize()
    flow.current = {
      update(target, nextStill) {
        reduced = nextStill
        renderer.setTarget(target, nextStill)
        motion.setReducedMotion(nextStill); motion.invalidate()
      },
    }
    return () => {
      flow.current = null
      motion.dispose(); observer.disconnect()
      document.removeEventListener("visibilitychange", visibility)
    }
  }, [])

  useEffect(() => { flow.current?.update({ energy, filled, fast, endless }, still) }, [energy, filled, fast, endless, still])

  return <canvas ref={ref} aria-hidden="true" data-slot="effort-flow" data-motion={still ? "still" : "running"} className={cn("cv-effort-flow", className)} />
}
