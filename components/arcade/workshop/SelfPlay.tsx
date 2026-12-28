"use client"

import { useEffect, useMemo, useState } from "react"
import { paint } from "./engine-art.ts"
import { paintV2, rays, solve, solveV2, start, startV2, step, stepV2, type CraftedAction, type CraftedGame } from "./engine.ts"
import "../art-palette.css"
import s from "./SelfPlay.module.css"

const STEP_MS = 430
const calm = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches

function film(game: CraftedGame, moves = (game.version === 2 ? solveV2(game, 0) : solve(game)) ?? "") {
  const route = Array.from(moves) as CraftedAction[]
  if (game.version === 2) {
    let run = startV2(game)
    const frames = [run, ...route.map(action => run = stepV2(game, run, action))]
    return frames.map(frame => ({ cell: frame.cell, box: frame.box, open: frame.open, mask: 0, won: frame.status === "won" }))
  }
  let run = start(game)
  const frames = [run, ...route.map(action => run = step(game, run, action))]
  return frames.map(frame => ({ cell: frame.cell, box: -1, open: false, mask: frame.mask, won: frame.status === "won" }))
}

/**
 * A board that plays its own shortest solution, over and over. With reduced
 * motion, or behind another window, it is a still picture of the start.
 */
export function SelfPlay({ game, title, solved, left }: {
  game: CraftedGame
  /** Without a title only the board is drawn, for small places. */
  title?: string
  solved?: string
  left?: string
}) {
  const art = useMemo(() => game.version === 2 ? paintV2(game) : paint(game), [game])
  const frames = useMemo(() => film(game), [game])
  const [at, setAt] = useState({ game, frame: 0 })
  const index = at.game === game ? Math.min(at.frame, frames.length - 1) : 0
  useEffect(() => {
    if (calm() || frames.length < 2) return
    let timer = 0
    function plan() {
      window.clearTimeout(timer)
      if (document.hidden) return
      timer = window.setTimeout(() => setAt({ game, frame: index + 1 < frames.length ? index + 1 : 0 }),
        index === 0 ? 2 * STEP_MS : index + 1 < frames.length ? STEP_MS : 2300)
    }
    plan()
    document.addEventListener("visibilitychange", plan)
    return () => { window.clearTimeout(timer); document.removeEventListener("visibilitychange", plan) }
  }, [game, frames, index])
  const level = game.version === 2 ? game.levels[0] : game
  const now = frames[index], before = frames[Math.max(0, index - 1)]
  const danger = game.version === 1 && game.mechanic === "avoid" && !now.won ? rays(game, index) : []
  const jump = index === 0 || (now.cell % 7 !== before.cell % 7 && Math.floor(now.cell / 7) !== Math.floor(before.cell / 7)) || level.board.join("")[now.cell] === "P"
  return <div className={s.root} aria-hidden="true" dir="ltr" data-testid="arcade-self-play" data-won={now.won}>
    <img className={s.scene} src={art.background} alt="" draggable={false}/>
    {title !== undefined && <div className={s.bar}><b>{title}</b><span>{left?.replace("{count}", String(level.turns - index))}</span></div>}
    <Board level={level} art={art} now={now} danger={danger} jump={jump} still={index === 0}/>
    {now.won && solved && <b className={s.won}>{solved.replace("{count}", String(frames.length - 1))}</b>}
  </div>
}

type FilmFrame = ReturnType<typeof film>[number]

/** One moment of a board. */
function Board({ level, art, now, danger, jump, still }: {
  level: { mechanic: string; board: readonly string[] }
  art: ReturnType<typeof paint> | ReturnType<typeof paintV2>
  now: FilmFrame
  danger: readonly number[]
  /** The hero, or everything, is put in its place without moving there. */
  jump?: boolean
  still?: boolean
}) {
  const tiles = useMemo(() => level.board.join(""), [level])
  const place = (cell: number) => ({ "data-x": cell % 7, "data-y": Math.floor(cell / 7) })
  let star = -1
  const object = (mark: string) => {
    switch (mark) {
      case "#": return art.wall
      case "!": return level.mechanic === "avoid" ? art.sentry : art.spike
      case "E": return art.door
      case "*": star++; return now.mask & (1 << star) ? undefined : art.star
      case "P": return "portal" in art ? art.portal : undefined
      case "S": return "portal" in art ? now.open ? art.switchOn : art.switchOff : undefined
      case "D": return "portal" in art ? now.open ? art.barrierOpen : art.barrier : undefined
    }
  }
  return <div className={s.board}>
    {Array.from(tiles, (mark, cell) => {
      const src = object(mark)
      return <span key={cell} data-danger={danger.includes(cell) || undefined}>{src && <img src={src} alt="" draggable={false}/>}</span>
    })}
    {"box" in art && now.box >= 0 && <i className={s.piece} data-jump={still || undefined} {...place(now.box)}><img src={art.box} alt="" draggable={false}/></i>}
    <i className={s.piece} data-jump={jump || undefined} {...place(now.cell)}><img src={art.avatar} alt="" draggable={false}/></i>
  </div>
}

/** The board as it stood after the person's own first moves: their picture of the game, drawn again from those moves. */
export function PlayedBoard({ game, moves }: { game: CraftedGame; moves: string }) {
  const art = useMemo(() => game.version === 2 ? paintV2(game) : paint(game), [game])
  const frames = useMemo(() => film(game, moves), [game, moves])
  const now = frames[frames.length - 1]
  const danger = game.version === 1 && game.mechanic === "avoid" && !now.won ? rays(game, moves.length) : []
  return <div className={s.root} aria-hidden="true" dir="ltr" data-testid="arcade-played-board" data-moves={moves}>
    <img className={s.scene} src={art.background} alt="" draggable={false}/>
    <Board level={game.version === 2 ? game.levels[0] : game} art={art} now={now} danger={danger} jump still/>
  </div>
}
