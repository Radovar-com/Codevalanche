"use client"

import { Button } from "@/components/ui/button"
import { readSave, writeSave } from "../../saves.ts"
import type { ArcadePoint } from "../../point.ts"
import { BUBBLES_NAME } from "../../../../lib/localization/arcade/names.ts"
import "../../art-palette.css"
import { useEffectEvent, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react"
import type { ArcadeStage } from "../../api.ts"
import { gameCopy, gameLocale } from "../../gameLocale.ts"
import { strings } from "./copy.ts"
import { aimAt, allowance, begin, center, clamp, fresh, limit, origin, play, restore, save, stages, type GroveCampaign } from "./grove.ts"
import { Forest, Orb } from "./Forest.tsx"
import styles from "./card.module.css"

type GroveTurn = ReturnType<typeof play>
function distance(a: ArcadePoint, b: ArcadePoint) {
  return Math.hypot(a.x - b.x, a.y - b.y)
}
function position(path: ArcadePoint[], length: number) {
  for (let i = 1; i < path.length; i++) {
    const a = path[i-1]
    const b = path[i]
    const d = distance(a, b)
    if (length < d) return { x: a.x + (b.x - a.x) * length / d, y: a.y + (b.y - a.y) * length / d }
    length -= d
  }
  return path[path.length - 1]
}

export default function Bubbles(props: ArcadeStage) {
  return <BubbleGrove key={props.storageKey} {...props}/>
}

function BubbleGrove({ locale, paused, saves, companion, sound, onResult, onMood }: ArcadeStage) {
  const id = useId()
  const l = gameCopy(locale, strings)
  const [campaign, setCampaign] = useState(() => {
    return restore(readSave(saves))
  })
  const { level, best, game } = campaign
  const [panel, setPanel] = useState<"help" | "levels" | null>(null)
  const [angle, setAngle] = useState(0)
  const [loaded, setLoaded] = useState<"current" | "next">("current")
  const swapped = loaded === "next"
  const [turn, setTurn] = useState<GroveTurn | null>(null)
  const projectile = useRef<SVGUseElement>(null)
  const pieces = useRef(new Map<number, SVGUseElement>())
  const bonus = useRef<SVGTextElement>(null)
  const clock = useRef(0)
  const board = useRef<SVGSVGElement>(null)
  const drag = useRef<number | null>(null)
  const over = game.status !== "playing"
  const won = game.status === "won"
  const last = level === stages.length - 1
  const ready = !paused && !over && !panel && !turn
  const guide = !over && !turn ? play(level, game, [angle, swapped]) : null
  const danger = guide && guide.game.status === "lost"
  const duration = turn ? turn.path.slice(1).reduce((d, p, i) => d + distance(turn.path[i], p), 0) / 1.15 : 0
  const color = swapped ? game.next : game.current
  const reserve = swapped ? game.current : game.next
  const remaining = allowance[level] - game.moves.length - Number(!!turn)
  const { reset, help, levels, record, swap, hint } = l
  const next = last ? l.tour : l.next
  function commit(value: GroveCampaign) {
    setCampaign(value)
    writeSave(saves, save(value))
  }
  function togglePanel(target: "help" | "levels") {
    if (paused || turn) return
    if (target === "help" && panel !== "help") onMood?.("thinking")
    setPanel(panel === target ? null : target)
  }
  function select(index: number) {
    if (paused || turn || (index > 0 && !best[index - 1])) return
    drag.current = null
    commit({ level: index, best, game: begin(index) })
    setPanel(null)
    setLoaded("current")
    setAngle(0)
    board.current?.focus({ preventScroll: true })
  }
  function exchange() {
    if (!ready || color === reserve) return
    drag.current = null
    setLoaded(swapped ? "current" : "next")
    sound("pop")
  }
  function fire(a: number) {
    if (!ready) return
    drag.current = null
    setAngle(a)
    clock.current = 0
    setTurn(play(level, game, [a, swapped]))
    sound("pop")
  }

  const cue = useEffectEvent(sound)
  const finish = useEffectEvent(() => {
    if (!turn) return
    const result = turn.game
    const records = best.slice()
    const success = result.status === "won"
    if (success) records[level] = Math.max(records[level], result.points)
    setTurn(null)
    setLoaded("current")
    commit({ level, best: records, game: result })
    if (result.status !== "playing") {
      if (success) sound("win")
      onResult({ score: result.points, level: level + 1, won: success, mode: "campaign" })
    }
  })

  useLayoutEffect(() => {
    if (paused || panel) drag.current = null
    if (!turn || paused) return
    let token = 0
    let previous = performance.now()
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)")
    const end = duration + (turn.gain ? 280 : 60)
    // Only the moving orb and the pieces affected by the impact need repainting.
    const affected = [...turn.popped, ...turn.dropped].map(i => ({
      node: pieces.current.get(i), point: center(i), drop: turn.dropped.includes(i),
    }))
    function animate(now: number) {
      if (!turn) return
      const old = clock.current
      const time = reduced.matches ? end : old + Math.max(0, Math.min(60, now - previous))
      clock.current = time
      previous = now
      if (old < duration && time >= duration && turn.gain) cue("spark")
      if (time >= end) { finish(); return }
      const p = position(turn.path, time * 1.15)
      const burst = Math.max(0, (time - duration) / 280)
      projectile.current?.setAttribute("transform",
        `translate(${p.x} ${p.y}) scale(${turn.popped.length ? 1 - burst : 1})`)
      if (burst > 0) {
        for (const {node, point, drop} of affected) {
          const y = point.y + (drop ? burst * burst * 115 : 0)
          node?.setAttribute("transform", `translate(${point.x} ${y}) scale(${1 - burst * (drop ? .72 : 1)})`)
        }
        bonus.current?.setAttribute("opacity", "1")
        bonus.current?.setAttribute("y", String(320 - burst * 23))
      }
      token = requestAnimationFrame(animate)
    }
    token = requestAnimationFrame(animate)
    return () => cancelAnimationFrame(token)
  }, [turn, paused, panel, duration])

  function aim(e: PointerEvent<SVGSVGElement>) {
    const rect = e.currentTarget.getBoundingClientRect()
    const x = (e.clientX - rect.left) * 360 / rect.width
    const y = (e.clientY - rect.top) * 390 / rect.height
    const result = aimAt(x, y)
    if (y < origin.y - 10) setAngle(result)
    return { result, valid: x >= 0 && x <= 360 && y >= 0 && y < origin.y - 10, x, y }
  }
  function keys(e: KeyboardEvent<SVGSVGElement>) {
    if (!ready || e.altKey || e.ctrlKey || e.metaKey) return
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      setAngle(a => clamp(a + (e.key === "ArrowLeft" ? -1 : 1) * (e.shiftKey ? 5 : 1)))
    } else if (e.key === " " || e.key === "Enter") {
      if (!e.repeat) fire(angle)
    } else if (e.key.toLowerCase() === "x") {
      if (!e.repeat) exchange()
    } else if (e.key === "Escape") drag.current = null
    else return
    e.preventDefault()
    e.stopPropagation()
  }

  const message = panel === "levels" ? l.choose :
    over ? `${record} · ${best[level]}` :
    danger ? l.danger :
    guide?.dropped.length ? l.match.replace("{pop}", String(guide.popped.length))
      .replace("{drop}", String(guide.dropped.length)) : hint
  return <div className={styles.card} lang={gameLocale(locale)} dir="ltr">
    <div className={styles.scene}>
      <svg ref={board} viewBox="0 0 360 390" className={styles.board} tabIndex={over || panel ? -1 : 0}
        role="application" aria-label={[BUBBLES_NAME, hint, angle + "°"].join(" · ")}
        onKeyDown={keys}
        onPointerDown={e => {
          if (!ready || !e.isPrimary || e.button !== 0) return
          e.currentTarget.focus({ preventScroll: true })
          const {x,y} = aim(e)
          if (Math.hypot(x - 246, y - 355) < 23) { exchange(); return }
          drag.current = e.pointerId
          e.currentTarget.setPointerCapture(e.pointerId)
        }}
        onLostPointerCapture={e => { if (drag.current === e.pointerId) drag.current = null }}
        onPointerMove={e => {
          if (ready && (drag.current === e.pointerId || (drag.current === null && e.pointerType === "mouse" && !e.buttons))) aim(e)
        }}
        onPointerUp={e => {
          if (!ready || drag.current !== e.pointerId) return
          drag.current = null
          const {result, valid} = aim(e)
          if (valid) fire(result)
        }}>
        <Forest id={id} level={level}/>
        <g fill="var(--arc-art-gray-2)" fontSize="15" fontWeight="750">
          <text x="12" y="23">{l.level.replace("{n}", (level + 1) + "/" + stages.length)}</text>
          <text x="180" y="23" textAnchor="middle" fill="var(--arc-art-amber-58)">★ {game.points}{game.combo > 1 && `  ×${game.combo}`}</text>
          <text x="348" y="23" textAnchor="end">{(remaining === 1 ? l.shot : l.shots).replace("{n}", String(remaining))}</text>
        </g>
        {game.board.map((value, i) => {
          if (value === null) return null
          const p = center(i)
          return <Orb key={i} id={id} color={value} {...p} ref={node => {
            if (node) pieces.current.set(i,node)
            else pieces.current.delete(i)
          }}/>
        })}
        {guide && <g>
          <polyline points={guide.path.map(p => p.x + "," + p.y).join(" ")}
            stroke={danger ? "var(--arc-art-red-40)" : "var(--arc-art-yellow-97)"} strokeWidth="4" strokeDasharray=".5 11" strokeLinecap="round" fill="none"/>
          <g opacity=".6"><Orb id={id} color={color} {...center(guide.id)}/></g>
          <circle cx={center(guide.id).x} cy={center(guide.id).y} r="17" stroke={danger ? "var(--arc-art-red-34)" : "white"} strokeWidth="2" fill="none"/>
        </g>}
        <Orb ref={projectile} id={id} color={color} {...origin} scale={turn ? 1 : 1.1}/>
        {turn && turn.gain > 0 && <text ref={bonus} opacity="0" x="180" y="320" fill="var(--arc-art-yellow-68)" stroke="var(--arc-art-violet-8)"
          strokeWidth="4" paintOrder="stroke" fontSize="23" fontWeight="850" textAnchor="middle">+{turn.gain}</text>}
        <rect x="91" y="338" height="31" width="54" rx="15" fill="var(--arc-art-violet-3)" opacity=".88"/>
        <text x="118" y="359" fontSize="16" fontWeight="800" textAnchor="middle" fill="var(--arc-art-amber-55)">{angle}°</text>
        <circle cx="246" cy="355" r="20" fill="var(--arc-art-indigo-17)" stroke="var(--arc-art-violet-62)" strokeWidth="2"/>
        <Orb id={id} x={246} y={355} color={reserve} scale={.82}/>
        <path d="M266 352h15l-5 -5m5 11h-15l5 5" fill="none" stroke="var(--arc-art-gray-2)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"/>
      </svg>
      {(over || panel) && <div className={styles.overlay} dir="auto">
        {panel === "help" ? <>
          <strong>{help}</strong>
          <span>{l.rules}</span>
          <span>{l.keys}</span>
        </> : panel === "levels" ? <>
          <strong>{levels}</strong>
          <div className={styles.grid} dir="ltr">{best.map((n,i) => <Button variant="native" size="unstyled" type="button" key={i} aria-disabled={paused || (i > 0 && !best[i-1])}
            tabIndex={i > 0 && !best[i-1] ? -1 : 0}
            aria-current={i === level} onClick={() => select(i)}>{i+1}<small>{n || "—"}</small></Button>)}</div>
        </> : <>
          <strong>{won ? (last ? l.complete : l.cleared) :
            game.board.slice(limit * 9).some(v => v !== null) ? l.line : l.out}</strong>
          <span>★ {l.points.replace("{n}", String(game.points))}</span>
        </>}
        <Button variant="native" size="unstyled" type="button" className={styles.primary} aria-disabled={paused}
          onClick={() => {
            if (paused) return
            if (panel) {
              setPanel(null)
              if (!over) board.current?.focus({ preventScroll: true })
            } else select(won ? (level + 1) % stages.length : level)
          }}>
          {panel ? l.back : won ? next : reset}
        </Button>
      </div>}
    </div>
    <div className={styles.hint}>
      <span className={styles.avatar} title={companion.name} aria-label={companion.name}>{companion.avatar}</span>
      <span aria-live="polite"><b className={styles.name}>{companion.name}</b> · <bdi>{message}</bdi></span>
    </div>
    <div className={styles.actions}>
      <Button variant="native" size="unstyled" type="button" aria-disabled={paused || !!turn} onClick={() => togglePanel("levels")} aria-label={levels} title={levels}>
        <svg width="17" height="17" viewBox="0 0 16 16" fill="currentColor">{[0,1,2,3].map(i =>
          <rect key={i} x={i%2*9} y={Math.floor(i/2)*9} width="7" height="7" rx="1.5"/>)}</svg>
      </Button>
      <Button variant="native" size="unstyled" type="button" aria-disabled={paused || !!turn} onClick={() => select(level)} aria-label={reset} title={reset}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M3 4v6h6M3 10a9 9 0 1 1 1 7"/></svg>
      </Button>
      <Button variant="native" size="unstyled" type="button" aria-disabled={paused || !!turn} onClick={() => togglePanel("help")} title={help} aria-label={help}>?</Button>
      <Button variant="native" size="unstyled" type="button" aria-disabled={!ready || color === reserve} onClick={exchange} className={styles.swap}>{swap}</Button>
      <Button variant="native" size="unstyled" type="button" aria-disabled={!ready} className={styles.primary}
        onClick={() => fire(angle)}>
        {l.shoot}
      </Button>
    </div>
  </div>
}
