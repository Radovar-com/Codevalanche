"use client"

import { Button } from "@/components/ui/button"
import { readSave, writeSave } from "../../saves.ts"
import "../../art-palette.css"
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react"
import type { ArcadeStage } from "../../api.ts"
import { gameCopy, gameLocale } from "../../gameLocale.ts"
import { Undo, undoShortcut } from "../../Undo.tsx"
import { strings } from "./copy.ts"
import { advance, directions, encode, levels, newRun, restore, slide, spec, type ReactorAction, type ReactorDirection, type ReactorRun } from "./reactor.ts"
import { Circuit, Core } from "./Core.tsx"
import c from "./reactor.module.css"

const angle = { left: 180, up: -90, down: 90, right: 0 }
const shortcuts = ["ArrowLeft", "ArrowUp", "ArrowDown", "ArrowRight"]
type ReactorDrag = { x: number; y: number; id: number }
type Motion = { from: number[]; to: number[] }

export default function MergeReactor(props: ArcadeStage) {
  return <ReactorGame key={props.storageKey} {...props}/>
}

function ReactorGame({ companion, saves, paused, locale, onResult, onMood, sound }: ArcadeStage) {
  const l = gameCopy(locale, strings)
  const root = useRef<HTMLDivElement>(null)
  const drag = useRef<ReactorDrag | null>(null)
  const [run, setRun] = useState(() => {
    return restore(readSave(saves))
  })
  useLayoutEffect(() => { if (paused) drag.current = null }, [paused])
  const current = useRef(run)
  const [panel, setPanel] = useState<"help" | "restart" | null>(null)
  const [answer, setAnswer] = useState<Motion | "refused" | null>(null)
  const invalid = answer === "refused"
  const motion = answer === "refused" ? null : answer
  const s = run.state
  const { target, unit } = spec(s.level)
  const max = Math.max(...s.grid)
  const won = s.phase === "won"
  const live = s.phase === "playing"
  const canUndo = !paused && !panel && live && !!s.undo
  const help = l.help
  const restart = l.restartLabel
  const labels = [l.left, l.up, l.down, l.right]

  function save(next: ReactorRun) {
    current.current = next
    setRun(next)
    writeSave(saves, encode(next))
  }

  function show(next: typeof panel) {
    if (paused) return
    drag.current = null
    setAnswer(null)
    setPanel(next)
    if (next === "help") onMood?.("thinking")
    root.current?.focus({ preventScroll: true })
  }

  function begin(next = false) {
    if (paused) return
    save(newRun(Math.min(levels, s.level + Number(next)), run.best))
    show(null)
    sound("pop")
  }

  function act(action: ReactorAction) {
    if (paused || panel || !live) return
    const before = current.current
    const next = advance(before, action)
    if (next === before) {
      if (action !== "undo") setAnswer("refused")
      return
    }
    drag.current = null
    setAnswer(action === "undo" ? null : {
      from: before.state.grid, to: slide(before.state.grid, action).destinations
    })
    save(next)
    const after = next.state
    if (action === "undo") root.current?.focus({ preventScroll: true })
    if (after.phase !== "playing") {
      root.current?.focus({ preventScroll: true })
      onResult({ score: after.score, level: after.level, won: after.phase === "won", mode: "campaign" })
    }
    sound(after.phase === "won" ? "win" : action !== "undo" && after.depth ? "spark" : "pop")
  }

  function key(e: KeyboardEvent) {
    if (paused || undoShortcut(e, () => { if (canUndo) act("undo") }) || e.ctrlKey || e.metaKey || e.altKey) return
    if (e.key === "Escape" && panel) {
      e.stopPropagation()
      show(null)
      return
    }
    if (panel || !live) return
    const action = e.key.toLowerCase() === "z" ? "undo" : directions[shortcuts.indexOf(e.key)]
    if (!action) return
    e.preventDefault()
    e.stopPropagation()
    if (!e.repeat) act(action)
  }

  function down(e: PointerEvent<HTMLDivElement>) {
    if (paused || panel || !live || !e.isPrimary || e.button !== 0) return
    root.current?.focus({ preventScroll: true })
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { x: e.clientX, y: e.clientY, id: e.pointerId }
  }

  function up(e: PointerEvent<HTMLDivElement>) {
    const start = drag.current
    if (!start || start.id !== e.pointerId) return
    drag.current = null
    const x = e.clientX - start.x, y = e.clientY - start.y
    if (Math.max(Math.abs(x), Math.abs(y)) < 14) return
    const direction: ReactorDirection = Math.abs(x) > Math.abs(y) ? x < 0 ? "left" : "right" : y < 0 ? "up" : "down"
    act(direction)
  }

  const back = <Button variant="native" size="unstyled" className={c.primary} onClick={() => show(null)}>{l.back}</Button>
  const message = invalid ? l.invalid :
    !live ? (won ? l.online : l.offline) :
    s.depth >= 2 ? l.chain + " ×" + s.depth + "  ·  +" + s.gained + "  ·  " + l.cell + " " + s.grid[s.spawn] :
    l.swipe.replace("{n}", String(target))
  return <div ref={root} tabIndex={0} role="group" aria-label={l.title} lang={gameLocale(locale)} dir="ltr" className={c.game}
    onKeyDown={key} inert={paused} data-paused={paused}>
    <div className={c.hud}>
      <strong><svg viewBox="0 0 16 22" aria-hidden="true"><path d="M10 1L1 13H7L5 21L15 8H9Z" fill="var(--arc-art-yellow-12)" stroke="var(--arc-art-yellow-91)" strokeLinejoin="round"/></svg>{s.score}</strong>
      <span>{l.level} {s.level}/{levels}</span>
      <b data-low={s.turns < 5}>{(s.turns === 1 ? l.oneMove : l.moves).replace("{n}", String(s.turns))}</b>
    </div>
    <div className={c.field}>
      <div className={c.lines}><Circuit/></div>
      <div className={c.side}>
        <b>{l.target}</b>
        <div className={c.core}><Core progress={max / target}/><strong>{target}</strong></div>
        <span>{l.maximum} {max}</span>
        <div className={c.avatar} aria-hidden="true">{companion.avatar}</div>
        <span title={companion.name}>{companion.name}</span>
        <Undo locale={locale} className={c.undo} available={canUndo} onUndo={() => act("undo")}
          label={l.undo} companion={companion.name} spent={s.spent}/>
      </div>
      <div className={c.board} role="img" aria-label={s.grid.map(v => v || l.empty).join(", ")} onPointerDown={down} onPointerUp={up}
        onLostPointerCapture={e => { if (drag.current?.id === e.pointerId) drag.current = null }}
        onPointerCancel={() => { drag.current = null }}>
        {s.grid.map((v, i) => <div key={i} className={c.socket}>
          {v > 0 && <span key={run.history} className={c.tile} data-rank={Math.log2(v / unit)}
            data-animate={!motion ? "" : s.spawn === i ? "spawn" : "land"}>{v}</span>}
        </div>)}
        {motion && <div className={c.flight} key={run.history}>
          {motion.from.map((v, i) => {
            const to = motion.to[i]
            return <div key={i}>{v > 0 && <span className={c.tile} data-rank={Math.log2(v / unit)}
              data-dx={to % 4 - i % 4} data-dy={Math.floor(to / 4) - Math.floor(i / 4)}>{v}</span>}</div>
          })}
        </div>}
      </div>
    </div>
    {!panel && <div className={c.feedback} aria-live="polite" data-chain={!invalid && s.depth >= 2}>{message}</div>}
    {panel === "help" ? <div className={c.panel}>
      <b>{help}</b>
      <p dir="auto">{l.rules}</p>
      <p dir="auto">{l.spawn.replace("{a}", String(unit)).replace("{b}", String(unit * 2)).replace("{c}", String(unit * 4))}</p>
      <p dir="auto">{l.undoHelp.replace("{name}", () => companion.name)}</p>{back}
    </div> : panel === "restart" ? <div className={c.panel}>
      <b>{l.confirm}</b>
      <div className={c.buttons}>{back}<Button variant="native" size="unstyled" onClick={() => begin()}>{l.restart}</Button></div>
    </div> : !live ? <div className={c.panel}>
      <b>{won ? l.peak.replace("{n}", String(s.score)).replace("{p}", String(s.peak)) :
        s.turns ? l.locked : l.out}</b>
      <Button variant="native" size="unstyled" className={c.primary} onClick={() => begin(won)}>{won && s.level < levels ?
        l.next.replace("{n}", String(s.level + 1)) : l.again}</Button>
    </div> : <div className={c.arrows}>
      {directions.map((d, i) => <Button variant="native" size="unstyled" key={d} aria-label={labels[i]} onClick={() => act(d)}>
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path transform={"rotate(" + angle[d] + " 12 12)"} d="M3 12H21M13 4L21 12L13 20" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.4"/>
        </svg>
      </Button>)}
    </div>}
    <div className={c.footer}>
      <span>{l.best} {run.best}</span>
      <Button variant="native" size="unstyled" title={help} aria-label={help} onClick={() => show(panel === "help" ? null : "help")}>?</Button>
      <Button variant="native" size="unstyled" title={restart} aria-label={restart} onClick={() => show(panel === "restart" ? null : "restart")}>↻</Button>
    </div>
  </div>
}
