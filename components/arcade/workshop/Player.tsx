"use client"

import { Button } from "@/components/ui/button"
import type { Keeping } from "../saves.ts"
import { withShortcut } from "../Undo.tsx"
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react"
import {
  actions, rays, restoreGame, rhythm, saveGame, start, stars, step,
  paintV2, resetV2, restoreGameV2, saveGameV2, selectLevelV2, startV2, stepV2, wordsV2,
  type CraftedAction, type CraftedGame, type CraftedState, type RunV2,
} from "./engine.ts"
import { paint } from "./engine-art.ts"
import { words } from "./engine-locale.ts"
import { gameCopy } from "../gameLocale.ts"
import { checkedGame } from "./GameCover.tsx"
import s from "./Player.module.css"


type PlayerSound = "move" | "star" | "invalid" | "win"
export type PlayerProps = {
  game: CraftedGame
  embedded?: boolean
  locale?: string
  paused?: boolean
  resume?: string | null
  onSave?: (raw: string) => void
  onSound?: (event: PlayerSound) => void
  onError?: (message: string) => void
  onFinish?: (score: number, won: boolean) => void
}

const keys = ["ArrowLeft","ArrowRight","ArrowUp","ArrowDown"," "]
const arrows = ["←","→","↑","↓"]
const controls = {
  undo: "player.undo",
  swipe: "player.swipe",
} as const

// A positioned grid child covers one cell. The six gutters use 0.75% each, as .board says.
// Relative translations stay aligned during a resize without reading layout.
const gutter = .75
const pitch = 100 + 100 * gutter * 7 / (100 - 6 * gutter)
function Actor({ cell, src, avatar, paused, moved, teleport }: {
  cell: number; src: string; avatar?: string; paused?: boolean; moved: boolean; teleport?: boolean
}) {
  const element = useRef<HTMLSpanElement>(null)
  const previous = useRef(cell)
  const animation = useRef<Animation | null>(null)
  useLayoutEffect(() => {
    const node = element.current
    const from = previous.current
    previous.current = cell
    if (!moved || from === cell || !node?.animate || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return
    const x = from % 7 - cell % 7
    const y = Math.floor(from / 7) - Math.floor(cell / 7)
    const distance = Math.abs(x) + Math.abs(y)
    const warp = teleport && distance > 1
    const motion = node.animate([
      warp ? { transform:"scale(.45)", opacity:.18 } : { transform:`translate(${x*pitch}%,${y*pitch}%)` },
      { transform:"translate(0%,0%)", opacity:1 },
    ], { duration: Math.min(230, 82 + 26 * distance), easing:"cubic-bezier(.22,.69,.36,1)" })
    animation.current = motion
    return () => { motion.cancel(); animation.current = null }
  },[cell,moved,teleport])
  useLayoutEffect(() => {
    const motion = animation.current
    if (paused && motion?.playState === "running") motion.pause()
    else if (!paused && motion?.playState === "paused") motion.play()
  },[paused,cell])
  return <span ref={element} className={s.actor} data-cell={cell} data-box={avatar ? undefined : ""} data-row={Math.floor(cell/7)+1} data-column={cell%7+1}>
    <img alt="" data-avatar={avatar} src={src} draggable={false}/>
  </span>
}

type PlayerRun = CraftedState | RunV2

function Session({ game, embedded, locale = "en", paused, resume, onSave, onSound, onError, onFinish }: PlayerProps) {
  const campaign = game.version === 2 ? game : null
  const copy = useMemo(() => campaign ? wordsV2(locale) : null,[campaign,locale])
  const w = useMemo(() => copy ?? words(locale, game.version === 1 ? game.board : undefined), [locale,game,copy])
  const labels = gameCopy(locale, controls)
  const fmt = useMemo(() => new Intl.NumberFormat(w.lang),[w.lang])
  const text = useId()
  const surface = useRef<HTMLDivElement>(null)
  // Hydrate only on mount. A parent echoing a save must not reapply the move
  // or replay a completion notification.
  const [state,setState] = useState<PlayerRun | null>(() => {
    try { return game.version === 2 ? restoreGameV2(game,resume) : restoreGame(game,resume) }
    catch { return null }
  })
  const run = state && "level" in state ? state : null
  const level = game.version === 1 ? game : game.levels[run?.level ?? 0]
  const instructions = game.version === 1 ? w[game.mechanic] : copy![game.levels[run?.level ?? 0].mechanic]
  const complete = run && campaign && run.completed === campaign.levels.length && run.level === campaign.levels.length-1
  const score = run?.total ?? state?.score ?? 0
  const {art,extra} = useMemo(() => {
    if (game.version === 1) return {art:paint(game),extra:null}
    const art = paintV2(game)
    return {art,extra:art}
  },[game])
  const tiles = useMemo(() => level.board.join(""), [level])
  const items = useMemo(() => Array.from(tiles, (c,i) => c === "*" ? i : -1).filter(i => i >= 0), [tiles])
  const current = useRef(state)
  const [previous,setPrevious] = useState<PlayerRun | null>(null)
  const gesture = useRef<{id:number; x:number; y:number} | null>(null)
  // A native click can arrive after resume even if the press began before pause.
  const interruptedPointer = useRef(false)
  const interruptedSpace = useRef(false)
  useLayoutEffect(() => {
    function interrupt() {
      gesture.current = null
      interruptedPointer.current = true
      interruptedSpace.current = true
    }
    if (paused) { interrupt(); return }
    window.addEventListener("blur",interrupt)
    document.addEventListener("visibilitychange",interrupt)
    return () => {
      window.removeEventListener("blur",interrupt)
      document.removeEventListener("visibilitychange",interrupt)
    }
  },[paused])
  const puzzle = !!campaign || level.mechanic === "puzzle"
  // The position a move was refused from; any other position clears the note.
  const [refused,setRefused] = useState<PlayerRun | null>(null)
  const [keeping,setKeeping] = useState<Keeping>("kept")
  const finished = !state || state.status !== "playing"
  const phase = state && !finished && game.version === 1 && game.mechanic === "avoid"
    ? state.moves.length % rhythm(game).length : -1
  const mask = state && "mask" in state ? state.mask : 0
  const open = !!run?.open
  const terrain = useMemo(() => {
    const danger = phase < 0 || game.version === 2 ? [] : rays(game,phase)
    return Array.from(tiles, (mark,i) => {
      let object: string | undefined
      switch (mark) {
        case "#": object = art.wall; break
        case "!": object = level.mechanic === "avoid" ? art.sentry : art.spike; break
        case "E": object = art.door; break
        case "*": if (!(mask & (1 << items.indexOf(i)))) object = art.star; break
        case "P": object = extra?.portal; break
        case "S": object = open ? extra?.switchOn : extra?.switchOff; break
        case "D": object = open ? extra?.barrierOpen : extra?.barrier; break
      }
      return <div key={i} data-danger={danger.includes(i)} data-tile={object ? mark : undefined}>
        {object && <img alt="" src={object} draggable={false}/>}
      </div>
    })
  }, [tiles,items,mask,phase,game,art,extra,open,level])
  const reported = useRef(false)
  useEffect(() => {
    if (!state && !reported.current) {
      reported.current = true
      onError?.(w.damaged)
    }
  },[state,onError,w.damaged])

  function commit(next: PlayerRun, remember = false) {
    const before = current.current
    setPrevious(remember ? before : null)
    gesture.current = null
    current.current = next
    setState(next)
    setRefused(null)
    try {
      if (campaign && "level" in next) onSave?.(saveGameV2(campaign,next))
      else if (game.version === 1 && "mask" in next) onSave?.(saveGame(game,next))
      setKeeping("kept")
    } catch {
      setKeeping("session")
      onError?.(w.failed)
    }
    if ("level" in next) {
      // Only crossing the final unlock reports a campaign, never browsing or replaying it.
      if (campaign && before && "level" in before && before.completed < next.completed &&
          next.completed === campaign.levels.length) onFinish?.(next.total,true)
    } else if (next.status !== "playing") onFinish?.(next.score,next.status === "won")
  }
  function cue(event: PlayerSound) {
    try { onSound?.(event) } catch (error) { reportError(error) }
  }
  function move(action: CraftedAction) {
    if (paused || !current.current || current.current.status !== "playing") return
    const prior = current.current
    const next = game.version === 2 && "level" in prior ? stepV2(game,prior,action)
      : game.version === 1 && "mask" in prior ? step(game,prior,action) : prior
    if (next === prior) { setRefused(prior); cue("invalid"); return }
    if (campaign && next.status === "won") surface.current?.focus({preventScroll:true})
    commit(next,puzzle && next.status !== "won")
    // Only live moves produce audio. A terminal result takes priority over a pickup.
    if (next.status === "won") cue("win")
    else if (next.status === "lost") cue("invalid")
    else if ("mask" in prior && "mask" in next && next.mask !== prior.mask) cue("star")
    else if ("level" in prior && "level" in next &&
      (prior.box !== next.box || prior.open !== next.open || tiles[next.cell] === "P")) cue("star")
    else cue("move")
  }
  function undo() {
    const prior = previous
    if (paused || !prior) return
    commit(prior)
    surface.current?.focus({preventScroll:true})
  }
  function restart() {
    if (paused) return
    if (game.version === 1) commit(start(game))
    else commit(run ? resetV2(game,run) : startV2(game))
    surface.current?.focus({preventScroll:true})
  }
  function choose(index: number) {
    if (paused || !campaign || !run || current.current !== run || index > run.completed ||
        index < 0 || index >= campaign.levels.length || run.level === index) return
    commit(selectLevelV2(campaign,run,index))
    surface.current?.focus({preventScroll:true})
  }
  return <div ref={surface} className={s.root} role="group" tabIndex={0} lang={w.lang} dir={w.dir}
    data-testid="workshop-player" data-state={state?.status ?? "invalid"} data-paused={!!paused}
    data-score={score} data-turns={level.turns - (state?.moves.length ?? 0)}
    data-level={run ? run.level+1 : undefined} data-completed={run?.completed} data-open={run?.open}
    aria-disabled={!!paused} aria-label={game.title} aria-describedby={text}
    onPointerDownCapture={()=>{ interruptedPointer.current = !!paused }}
    onClickCapture={e=>{
      if (paused || (e.detail > 0 && interruptedPointer.current)) {
        e.preventDefault()
        e.stopPropagation()
      }
    }}
    onKeyUp={e=>{
      if (e.key === " " && interruptedSpace.current) e.preventDefault()
    }}
    onKeyDown={e => {
      if (e.nativeEvent.isComposing || e.ctrlKey || e.altKey || e.metaKey) return
      if (e.key === " " && e.target instanceof HTMLButtonElement) {
        if (!e.repeat) interruptedSpace.current = !!paused
        if (paused || e.repeat) e.preventDefault()
        return
      }
      if (puzzle && e.key.toLowerCase() === "z") {
        e.stopPropagation()
        e.preventDefault()
        if (!e.repeat) undo()
        return
      }
      const d = keys.indexOf(e.key)
      if (d < 0 || (d === 4 && level.mechanic !== "avoid")) return
      e.stopPropagation()
      e.preventDefault()
      if (!paused && !e.repeat) move(actions[d])
    }}>
    <div className={s.bar}>
      {embedded?<p id={text}>{instructions}</p>:<strong dir="auto">{game.title}</strong>}
      <Button variant="native" size="unstyled" type="button" aria-disabled={!!paused} onClick={restart} data-testid="workshop-restart">
        <span aria-hidden="true">↻</span> {w.reset}
      </Button>
    </div>
    {!embedded&&<p id={text}>{instructions}</p>}
    {state ? <>
      {campaign && run && copy && extra && <div className={s.levels} role="group" aria-label={copy.level}>
        {campaign.levels.map((stage,i)=>{
          const icon = stage.mechanic === "push" ? extra.box : stage.mechanic === "portal" ? extra.portal : extra.switchOff
          const locked = i > run.completed
          const done = !!run.best[i]
          const label = copy.level+" "+fmt.format(i+1)+(done ? " · "+w.won : "")
          return <Button variant="native" size="unstyled" key={i} type="button" aria-label={label} title={label}
            data-stage={i+1} aria-current={run.level===i?"step":undefined}
            aria-disabled={!!paused || locked} onClick={()=>choose(i)}>
            {locked ? <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" stroke="currentColor" fill="none" strokeWidth="1.6">
              <rect x="3" y="7" width="10" height="8" rx="2"/><path d="M5 7V5a3 3 0 0 1 6 0v2"/>
            </svg> : done ? <span aria-hidden="true">✓</span> : <img alt="" src={icon} draggable={false}/>}
            {fmt.format(i+1)}
          </Button>
        })}
      </div>}
      <div className={s.board} dir="ltr" role="img"
        aria-label={game.title + " · " + labels.swipe}
        onPointerDown={e=>{
          if (paused || finished || !e.isPrimary || e.button !== 0) return
          surface.current?.focus({preventScroll:true})
          e.currentTarget.setPointerCapture(e.pointerId)
          gesture.current = {id:e.pointerId,x:e.clientX,y:e.clientY}
        }}
        onLostPointerCapture={e=>{ if (gesture.current?.id === e.pointerId) gesture.current = null }}
        onPointerCancel={e=>{ if (gesture.current?.id === e.pointerId) gesture.current = null }}
        onPointerUp={e=>{
          const from = gesture.current
          if (!from || e.pointerId !== from.id) return
          gesture.current = null
          const x = e.clientX-from.x, y = e.clientY-from.y
          const major = Math.max(Math.abs(x),Math.abs(y))
          if (major < 18 || major < Math.min(Math.abs(x),Math.abs(y))*1.25) return
          move(Math.abs(x)>Math.abs(y) ? (x<0?"L":"R") : (y<0?"U":"D"))
        }}>
        <img src={art.background} alt="" draggable={false}/>
        {terrain}
        {run && extra && run.box>=0 && <Actor key="box" cell={run.box} src={extra.box} moved={!!state.moves} paused={paused}/>}
        <Actor key="avatar" cell={state.cell} src={art.avatar} avatar={game.avatar} moved={!!state.moves}
          teleport={level.mechanic==="portal"} paused={paused}/>
        {paused && <strong className={s.pause}>{w.paused}</strong>}
      </div>
      <div className={s.status} role="status" data-testid="workshop-status">
        <span>{w.score} <b>{fmt.format(score)}</b></span>
        <span>{w.turns} <b>{fmt.format(level.turns - state.moves.length)}</b></span>
        {run && campaign && copy
          ? <span aria-label={copy.level}><i aria-hidden="true">✓</i> {fmt.format(run.completed)}/{fmt.format(campaign.levels.length)}</span>
          : <span aria-label={w.stars}><i aria-hidden="true">★</i> {fmt.format(stars(mask))}/{fmt.format(items.length)}</span>}
        {finished && <strong data-testid={"workshop-"+state.status}>
          {state.status === "lost" ? w.lost : complete && copy ? copy.complete : w.won}
          {run && run.score>0 && <bdi> · +{fmt.format(run.score)}</bdi>}
        </strong>}
        {refused && <strong>{w.blocked}</strong>}
      </div>
      {run && copy && campaign && run.status === "won" && run.level+1 < campaign.levels.length ?
        <Button variant="native" size="unstyled" type="button" className={s.next} data-testid="workshop-next"
          aria-disabled={!!paused} onClick={()=>choose(run.level+1)}>{copy.next} <span aria-hidden="true">{w.dir==="rtl"?"←":"→"}</span></Button>
      : <div className={s.pad} dir="ltr">
        {actions.map((action,i) => {
          if (action === "W" && level.mechanic !== "avoid") return null
          const label = w.arrows[i] ?? w.wait
          return <Button variant="native" size="unstyled" key={action} type="button" data-action={action} title={label} aria-label={label}
            aria-disabled={!!paused || finished} onClick={()=>move(action)}>
            <span aria-hidden="true">{arrows[i] ?? "⌛"}</span>
          </Button>
        })}
        {puzzle && <Button variant="native" size="unstyled" type="button" aria-disabled={!!paused || !previous}
          aria-label={labels.undo} title={withShortcut(labels.undo, "Z")} aria-keyshortcuts="Z"
          data-testid="workshop-undo" onClick={undo}><span aria-hidden="true">↶</span></Button>}
      </div>}
    </> : <p role="alert">{w.damaged}</p>}
    {keeping === "session" && <p role="alert">{w.failed}</p>}
  </div>
}

export default function Player(props: PlayerProps) {
  const safe = useMemo(() => checkedGame(props.game),[props.game])
  const error = words(props.locale ?? "en").invalid
  const reported = useRef(false)
  useEffect(() => {
    if (!safe && !reported.current) {
      reported.current = true
      props.onError?.(error)
    }
    if (safe) reported.current = false
  }, [safe,error,props.onError])
  return safe ? <Session key={JSON.stringify(safe)} {...props} game={safe}/> : <p role="alert">{error}</p>
}
