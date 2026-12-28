"use client"

import { Button } from "@/components/ui/button"
import { readSave, writeSave } from "../../saves.ts"
import { GOLF_NAME } from "../../../../lib/localization/arcade/names.ts"
import "../../art-palette.css"
import { useEffectEvent, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react"
import type { ArcadeStage } from "../../api.ts"
import { aimAt, clamp, courses, fresh, restore, save, score, simulate, start, type GolfCampaign, type Shot } from "./course.ts"
import { Landscape, Star } from "./Landscape.tsx"
import styles from "./card.module.css"
import { gameLocale } from "../../gameLocale.ts"
import { golfCopy } from "./copy.ts"

export default function Golf(props: ArcadeStage) {
  return <PocketGolf key={props.storageKey} {...props}/>
}

type GolfFlight = ReturnType<typeof simulate>
const defaultShot = { angle: 42, power: 88 }
// A timestamp offset must not turn a whole simulation step into 6.99999999999.
const frameIndex = (steps: number) => Math.floor(steps + 1e-9)

function PocketGolf({ locale, paused, saves, companion, sound, onResult, onMood }: ArcadeStage) {
  const lang = gameLocale(locale)
  const l = golfCopy(lang)
  const [campaign, setCampaign] = useState(() => {
    return restore(readSave(saves))
  })
  const { level, best, round } = campaign
  const course = courses[level]
  const [panel, setPanel] = useState<"help" | "levels" | null>(null)
  const [shot, setShot] = useState<Shot>(defaultShot)
  const [flight, setFlight] = useState<GolfFlight | null>(null)
  const [starFlight, setStarFlight] = useState<GolfFlight | null>(null)
  const ball = useRef<SVGGElement>(null)
  const trail = useRef<SVGGElement>(null)
  const clock = useRef(0)
  const drag = useRef<number | null>(null)
  const board = useRef<SVGSVGElement>(null)
  const over = round.status !== "playing"
  const won = round.status === "won"
  const ready = !paused && !over && !panel && !flight
  const remaining = course.par + 2 - round.shots.length - Number(!!flight)
  const preview = !flight && !over ? simulate(course, round, shot) : null
  const dots = preview?.frames.slice(0, Math.min((preview.impacts[0] ?? 100) + 10, 112))
    .map(p => p.x + "," + p.y).join(" ")
  const hasStar = round.star || (!!flight && starFlight === flight)
  const last = level === courses.length - 1
  const { reset, help, levels, record } = l
  const next = last ? l.tour : l.next
  const name = l.titles[level]
  function commit(value: GolfCampaign) {
    setCampaign(value)
    writeSave(saves, save(value))
  }
  function togglePanel(target: "help" | "levels") {
    if (paused || flight) return
    if (target === "help" && panel !== "help") onMood?.("thinking")
    setPanel(panel === target ? null : target)
  }
  function select(index: number) {
    if (paused || flight || (index > 0 && !best[index - 1])) return
    drag.current = null
    commit({ level: index, best, round: start(courses[index]) })
    setPanel(null)
    setShot(defaultShot)
    board.current?.focus({ preventScroll: true })
  }
  function hit(s: Shot) {
    if (!ready) return
    drag.current = null
    setShot(s)
    clock.current = 0
    setFlight(simulate(course, round, s))
    sound("pop")
  }

  const cue = useEffectEvent(sound)
  const finish = useEffectEvent(() => {
    if (!flight) return
    const result = flight.next
    const value = score(course, result)
    const records = best.slice()
    records[level] = Math.max(value, records[level])
    setFlight(null)
    setShot({ angle: result.ball.x > course.cup ? 146 : 34,
      power: clamp(Math.round(Math.sqrt(Math.abs(course.cup - result.ball.x)) * 5), 18, 98) })
    commit({ level, best: records, round: result })
    if (result.status !== "playing") {
      const success = result.status === "won"
      if (success) sound("win")
      onResult({ score: value, level: level + 1, won: success, mode: "campaign" })
    }
  })

  useLayoutEffect(() => {
    if (paused || panel) drag.current = null
    if (!flight || paused) return
    let token = 0
    let previous = performance.now()
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)")
    const dots = Array.from(trail.current?.children ?? [])
    function animate(now: number) {
      if (!flight) return
      const old = frameIndex(clock.current)
      clock.current += clamp(now - previous, 0, 60) * .084
      previous = now
      const i = frameIndex(clock.current)
      if (reduced.matches || i >= flight.frames.length - 1) {
        if (flight.next.star && !flight.frames[old].star) cue("spark")
        finish()
        return
      }
      if (i !== old) {
        const point = flight.frames[i]
        if (point.star && !flight.frames[old].star) {
          cue("spark")
          setStarFlight(flight) // Change the accessible hint once, on pickup.
        } else if (flight.impacts.some(k => k > old && k <= i)) cue("pop")
        ball.current?.setAttribute("transform", `translate(${point.x} ${point.y})`)
        const start = Math.max(0, i - dots.length)
        for (let j = 0; j < i - start; j++) {
          const p = flight.frames[start+j]
          dots[j].setAttribute("cx", String(p.x))
          dots[j].setAttribute("cy", String(p.y))
          if (j >= old) dots[j].setAttribute("opacity", String(.1 + j * .08))
        }
      }
      token = requestAnimationFrame(animate)
    }
    token = requestAnimationFrame(animate)
    return () => cancelAnimationFrame(token)
  }, [flight, paused, panel])

  function aim(e: PointerEvent<SVGSVGElement>) {
    const rect = e.currentTarget.getBoundingClientRect()
    const x = (e.clientX - rect.left) * 360 / rect.width
    const y = (e.clientY - rect.top) * 306 / rect.height
    const result = aimAt(round.ball, x, y)
    setShot(result)
    return { result, valid: x >= 0 && x <= 360 && y >= 0 && y <= 306 &&
      Math.hypot(x - round.ball.x, Math.min(0, y - round.ball.y)) > 10 }
  }
  function keys(e: KeyboardEvent<SVGSVGElement>) {
    if (!ready || e.altKey || e.ctrlKey || e.metaKey) return
    const delta = e.shiftKey ? 5 : 1
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      setShot(s => ({ ...s, angle: clamp(s.angle + (e.key === "ArrowLeft" ? delta : -delta), 5, 175) }))
    } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      setShot(s => ({ ...s, power: clamp(s.power + (e.key === "ArrowUp" ? delta : -delta), 8, 100) }))
    } else if (e.key === "Enter" || e.key === " ") {
      if (!e.repeat) hit(shot)
    } else if (e.key === "Escape") drag.current = null
    else return
    e.preventDefault()
    e.stopPropagation()
  }
  const message = over ? `${name} · ${record} ${best[level]}` :
    hasStar ? l.star : round.shots.length ? l.soft : l.aim
  return <div className={styles.card} lang={lang} dir="ltr">
    <div className={styles.scene}>
      <svg ref={board} viewBox="0 0 360 306" className={styles.board} tabIndex={over || panel ? -1 : 0}
        role="application" aria-label={[GOLF_NAME, name, message, shot.angle + "°", shot.power + "%"].join(" · ")}
        onKeyDown={keys}
        onPointerDown={e => {
          if (!ready || !e.isPrimary || e.button !== 0) return
          e.currentTarget.focus({ preventScroll: true })
          drag.current = e.pointerId
          e.currentTarget.setPointerCapture(e.pointerId)
          aim(e)
        }}
        onLostPointerCapture={e => { if (drag.current === e.pointerId) drag.current = null }}
        onPointerMove={e => {
          if (ready && (drag.current === e.pointerId || (drag.current === null && e.pointerType === "mouse" && !e.buttons))) aim(e)
        }}
        onPointerUp={e => {
          if (!ready || drag.current !== e.pointerId) return
          drag.current = null
          const { result, valid } = aim(e)
          if (valid) hit(result)
        }}>
        <Landscape course={course} level={level}/>
        {!hasStar && <Star x={course.star[0]} y={course.star[1]}/>}
        {preview && <g>
          <polyline points={dots}
            stroke="var(--arc-art-sky-14)" strokeWidth="5.5" strokeOpacity=".53" fill="none" strokeLinecap="round" strokeDasharray=".1 11"/>
          <polyline points={dots}
            stroke="white" strokeWidth="3.6" fill="none" strokeLinecap="round" strokeDasharray=".1 11"/>
        </g>}
        {flight && <g ref={trail}>{Array.from({length:7},(_,i)=>
          <circle key={i} r={1 + i * .55} fill="white" opacity="0"/>)}</g>}
        {!won && <g key={flight ? "flight" : "rest"} ref={ball} transform={`translate(${round.ball.x} ${round.ball.y})`}>
          <circle cy="1" r="6.8" fill="var(--arc-art-sky-12)"/><circle r="6" fill="var(--arc-art-blue-53)"/>
          <circle cx="-1" cy="-1.4" r="4.65" fill="white"/>
        </g>}
        <path d="M0 0H360V35H0ZM0 269H360V306H0Z" fill="var(--arc-art-sky-6)" opacity=".8"/>
        <g fill="var(--arc-art-gray-2)" fontSize="15" fontWeight="750">
          <text x="12" y="23">{l.hole} {level + 1}/{courses.length}</text>
          <text x="180" y="23" textAnchor="middle" fill="var(--arc-art-yellow-63)">{l.par} {course.par}</text>
          <text x="347" y="23" textAnchor="end">{l.remaining(remaining)}</text>
          <text x="12" y="293">{shot.angle}°</text>
          <rect x="60" y="282" width="100" height="9" rx="4" fill="var(--arc-art-blue-1)"/>
          <rect x="60" y="282" width={shot.power} height="9" rx="4" fill="var(--arc-art-lime-2)"/>
          <text x="168" y="293">{shot.power}%</text>
          <text x="348" y="293" textAnchor="end" fill="var(--arc-art-teal-36)">{l.wind} {course.wind < 0 ? "←" : course.wind > 0 ? "→" : ""} {Math.abs(course.wind)}</text>
        </g>
      </svg>
      {(over || panel) && <div className={styles.overlay}>
        {panel === "help" ? <>
          <strong>{name} · {l.par} {course.par}</strong>
          <span dir="auto">{l.instructions}</span>
          <span>{l.keys}</span>
        </> : panel === "levels" ? <>
          <strong>{levels}</strong>
          <div className={styles.grid}>{best.map((n,i) => <Button variant="native" size="unstyled" type="button" key={i} aria-disabled={paused || (i > 0 && !best[i-1])}
            tabIndex={i > 0 && !best[i-1] ? -1 : 0}
            aria-current={i === level} aria-label={`${i+1} · ${l.titles[i]}${n ? " · " + record + " " + n : ""}`} onClick={() => select(i)}>{i+1}<small>{n || "—"}</small></Button>)}</div>
        </> : <>
          <strong dir="auto">{won ? (last ? l.finished : round.shots.length === 1 ? l.ace : l.inCup) : l.lost}</strong>
          {won && <span dir="auto">{l.total(score(course, round))}{round.star && " · " + l.included}</span>}
        </>}
        <Button variant="native" size="unstyled" type="button" className={styles.primary} aria-disabled={paused}
          onClick={() => {
            if (paused) return
            if (panel) {
              setPanel(null)
              if (!over) board.current?.focus({ preventScroll: true })
            } else select(won ? (level + 1) % courses.length : level)
          }}>
          {panel ? l.back : won ? next : reset}
        </Button>
      </div>}
    </div>
    <div className={styles.hint}>
      <span className={styles.avatar} title={companion.name} aria-label={companion.name}>{companion.avatar}</span>
      <span aria-live="polite"><b className={styles.name}>{companion.name}</b> · <bdi>{panel === "levels" ? l.choose : message}</bdi></span>
    </div>
    <div className={styles.actions}>
      <Button variant="native" size="unstyled" type="button" aria-disabled={paused || !!flight} onClick={() => togglePanel("levels")} className={styles.wide}>{levels}</Button>
      <Button variant="native" size="unstyled" type="button" aria-disabled={paused || !!flight} onClick={() => select(level)} aria-label={reset} title={reset}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M3 4v6h6M3 10a9 9 0 1 1 1 7"/></svg>
      </Button>
      <Button variant="native" size="unstyled" type="button" aria-disabled={paused || !!flight} onClick={() => togglePanel("help")} title={help} aria-label={help}>?</Button>
      <Button variant="native" size="unstyled" type="button" aria-disabled={!ready} className={styles.primary}
        onClick={() => hit(shot)}>
        {l.hit}
      </Button>
    </div>
  </div>
}
