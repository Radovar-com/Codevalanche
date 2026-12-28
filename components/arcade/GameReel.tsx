"use client"

import { useEffect, useRef, useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { ArrowLeft, ArrowRight, Pause, Play } from "@/components/ui/icons/definitions"
import type { ArcadePageCopy } from "./workshop/templates.ts"
import s from "./GamePage.module.css"

export type GameSlide = { key: string; label: string; picture: ReactNode }

const TURN_MS = 4500
/** A finger that travelled less than this pressed, it did not swipe. */
const SWIPE_PX = 40

/** Pictures that move on by themselves. They wait under the pointer and the focus, and never start with reduced motion. */
export function GameReel({ slides, copy, label }: { slides: readonly GameSlide[]; copy: ArcadePageCopy; label: string }) {
  const [at, setAt] = useState(0)
  const [run, setRun] = useState<"moving" | "stopped">(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "stopped" : "moving")
  const [pointer, setPointer] = useState<"away" | "over">("away")
  const [focus, setFocus] = useState<"away" | "inside">("away")
  const from = useRef<number | undefined>(undefined)
  const count = slides.length, now = Math.min(at, count - 1)
  const go = (index: number) => setAt((index + count) % count)
  const waits = run === "stopped" || pointer === "over" || focus === "inside" || count < 2
  useEffect(() => {
    if (waits) return
    const timer = window.setTimeout(() => setAt((now + 1) % count), TURN_MS)
    return () => window.clearTimeout(timer)
  }, [waits, now, count])
  // Pictures have one order in every language, so the arrows and the swipe do too.
  return <div className={s.reel} dir="ltr" role="group" aria-roledescription="carousel" aria-label={label} data-testid="game-reel" data-at={now}
    onPointerEnter={event => { if (event.pointerType === "mouse") setPointer("over") }} onPointerLeave={() => setPointer("away")}
    onFocus={() => setFocus("inside")} onBlur={() => setFocus("away")}
    onPointerDown={event => { from.current = event.clientX }} onPointerCancel={() => { from.current = undefined }}
    onPointerUp={event => {
      const moved = from.current === undefined ? 0 : event.clientX - from.current
      from.current = undefined
      if (count > 1 && Math.abs(moved) > SWIPE_PX) go(now + (moved < 0 ? 1 : -1))
    }}>
    {slides.map((slide, index) => <figure key={slide.key} role="group" aria-label={slide.label} aria-hidden={index !== now}
      data-side={index < now ? "before" : index > now ? "after" : "now"}>{slide.picture}</figure>)}
    {count > 1 && <>
      <Button variant="native" size="unstyled" type="button" className={s.turn} data-side="left" aria-label={copy.turn[0]} title={copy.turn[0]} data-testid="reel-back" onClick={() => go(now - 1)}><ArrowLeft aria-hidden/></Button>
      <Button variant="native" size="unstyled" type="button" className={s.turn} data-side="right" aria-label={copy.turn[1]} title={copy.turn[1]} data-testid="reel-next" onClick={() => go(now + 1)}><ArrowRight aria-hidden/></Button>
      <div className={s.dots}>
        <Button variant="native" size="unstyled" type="button" aria-label={copy.moving[run === "moving" ? 0 : 1]} title={copy.moving[run === "moving" ? 0 : 1]} data-testid="reel-run"
          onClick={() => setRun(run === "moving" ? "stopped" : "moving")}>{run === "moving" ? <Pause aria-hidden/> : <Play aria-hidden/>}</Button>
        {slides.map((slide, index) => <Button variant="native" size="unstyled" type="button" key={slide.key} aria-label={slide.label} aria-current={index === now || undefined}
          data-testid="reel-dot" onClick={() => go(index)}><i/></Button>)}
      </div>
    </>}
  </div>
}
