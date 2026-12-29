"use client"

import { Button } from "@/components/ui/button"
import type { Keeping } from "../../saves.ts"
import { withShortcut } from "../../Undo.tsx"
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react"
import type { ArcadeStage } from "../../api.ts"
import { gameCopy, gameLocale } from "../../gameLocale.ts"
import { strings } from "./copy.ts"
import {
  cargo, classic, COLORS, daily, firstMove, fits, form, level, LIMIT, play, SIZE, suggest, TARGET,
  turns, variants, type DockMove, type DockPiece, type DockRound, type DockWave,
} from "./engine.ts"
import { readGame, todayGame, updateRound, writeGame, type DockGame } from "./save.ts"
import { Harbor } from "./Harbor.tsx"
import css from "./blocks.module.css"

const paths = {
  help: "M9 9a3 3 0 1 1 5 2.2Q12 12 12 14m0 3v.1M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0",
  restart: "M3 4v6h6M3 10a9 9 0 1 1 2 8",
  rotate: "M21 3v6h-6m6 0a9 9 0 1 0-1 8M9 9h6v6H9z",
  hint: "M9 18h6m-5 3h4m-5-6C8 13 5 12 5 8a7 7 0 1 1 14 0c0 4-3 5-4 7z",
  trophy: "M7 3h10v5q0 7-5 7T7 8zM7 5H3q0 7 5 7m9-7h4q0 7-5 7m-4 3v5m-4 1h8",
  calendar: "M4 5h16v16H4zm0 5h16M8 3v4m8-4v4m-7 8 2 2 4-4",
}
function Icon({ name }: { name: keyof typeof paths }) {
  return <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeLinecap="round" strokeLinejoin="round" strokeWidth="2"><path d={paths[name]} /></svg>
}

function Tile({ value }: { value: number }) {
  return <span className={css.tile} data-color={(value - 1) % COLORS}>
    {value > COLORS && <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 1l3 7 7 .8-5.3 5 1.4 7.3L12 17.4 5.9 21l1.4-7.3L2 8.8 9 8z" />
    </svg>}
  </span>
}

function Mini({ piece, angle }: { piece: DockPiece; angle: number }) {
  const shape = form(piece, angle)
  return <span className={css.mini} data-wide={shape.w}>
    {shape.cells.map((pos, i) =>
      <span key={pos} data-column={pos % SIZE} data-row={Math.floor(pos / SIZE)}>
        <Tile value={cargo(piece, i)} />
      </span>)}
  </span>
}

function today() {
  return new Date().toISOString().slice(0, 10)
}
function seed() {
  return Math.floor(Math.random() * 0xffffffff) + 1
}
function initial(round: DockRound): DockMove {
  if (!round.day && !round.moves) return { slot: 0, angle: 0, at: 44 }
  const move = firstMove(round)
  if (!move) return { slot: 0, angle: 0, at: -1 }
  const item = round.tray[move.slot]!
  const fitsAsDealt = round.grid.some((_, at) => fits(round.grid, form(item), at))
  return { slot: move.slot, angle: fitsAsDealt ? item.angle : move.angle, at: -1 }
}

type DockDrag = { id: number; slot: number; angle: number; fromTray: boolean }
type Feedback = { waves: DockWave[]; points: number }

export default function BlockHarbor(props: ArcadeStage) {
  return <Session key={props.storageKey} {...props} />
}

function Session({ saves, locale, sound, onMood, onResult, companion, paused }: ArcadeStage) {
  const l = gameCopy(locale, strings)
  const count = (template: string, value: number) => template.replace("{n}", String(value))
  const [game, setGame] = useState(() => readGame(saves, today(), seed()))
  const isDaily = game.mode === "daily"
  const round = isDaily ? game.daily! : game.classic
  const finished = round.outcome !== "playing"
  const won = round.outcome === "won"
  const [pick, setPick] = useState(() => initial(round))
  const [hover, setHover] = useState<number | null>(null)
  const [panel, setPanel] = useState<"help" | "restart" | null>(null)
  const [answer, setAnswer] = useState<Feedback | "refused" | null>(null)
  const feedback = answer === "refused" ? null : answer
  const [keeping, setKeeping] = useState<Keeping>("kept")
  const board = useRef<HTMLButtonElement>(null)
  const drag = useRef<DockDrag | null>(null)
  const locked = useRef<DockRound | null>(null)
  const covered = !!panel || finished
  const wasCovered = useRef(covered)
  useLayoutEffect(() => {
    if (paused) {
      drag.current = null
      return
    }
    if (wasCovered.current && !covered) board.current?.focus({ preventScroll: true })
    wasCovered.current = covered
  }, [covered, paused])
  const piece = round.tray[pick.slot]
  const shape = piece && form(piece, pick.angle)
  const at = hover ?? pick.at
  const blocked = paused || covered
  const canRotate = !blocked && !!piece && variants(piece).length > 1
  const legal = shape && fits(round.grid, shape, at)
  const best = isDaily ? game.dailyBest : game.best
  const hintAvailable = !isDaily || game.hints < 2
  const hintLabel = l.hint + (isDaily ? " · " + (2 - game.hints) : "")
  const { help, restart, rotate, again } = l
  const row = Math.floor(at / SIZE)
  const col = at % SIZE

  function openPanel(name: "help" | "restart") {
    if (!paused && !panel) setPanel(name)
  }

  function closePanel() {
    if (!paused) setPanel(null)
  }

  function save(next: DockGame) {
    setGame(next)
    setKeeping(writeGame(saves, next) ? "kept" : "session")
  }

  function show(next: DockGame) {
    drag.current = null
    setPanel(null)
    setHover(null)
    setAnswer(null)
    setPick(initial(next.mode === "daily" ? next.daily! : next.classic))
    save(next)
  }

  function changeMode(mode: DockGame["mode"]) {
    if (paused || panel || (mode === game.mode && (!isDaily || round.day === today()))) return
    show(mode === "classic" ? { ...game, mode } : todayGame(game, today()))
  }

  function reset() {
    if (paused) return
    const day = today()
    if (isDaily && round.day !== day) show(todayGame(game, day))
    else show(updateRound(game, isDaily ? daily(day) : classic(seed())))
  }

  function place(move: DockMove) {
    if (blocked || locked.current === round) return
    const result = play(round, move)
    if (!result) {
      setAnswer("refused")
      return
    }
    locked.current = round
    const { next, waves } = result
    if (next.outcome === "playing") board.current?.focus({ preventScroll: true })
    show(updateRound(game, next))
    setAnswer({ waves, points: next.score - round.score })
    if (next.outcome !== "playing") {
      const replay = "bh1." + next.seed + "." + next.moves
      onResult({
        score: next.score, level: level(next), won: next.outcome === "won",
        ...(isDaily ? { mode: "daily", challenge: next.day } : { mode: "campaign" }),
        ...(replay.length <= 16384 ? { replay } : {}),
      })
    }
    sound(next.outcome === "won" ? "win" : waves.length ? "spark" : "pop")
  }

  function select(slot: number) {
    const target = round.tray[slot]
    if (blocked || !target) return
    setPick({ slot, angle: slot === pick.slot ? pick.angle : target.angle, at: -1 })
    setHover(null)
    setAnswer(null)
  }

  function hint() {
    if (blocked || !hintAvailable) return
    const move = suggest(round)
    if (!move) return
    onMood?.("thinking")
    if (isDaily) save({ ...game, hints: game.hints + 1 })
    setPick(move)
    setAnswer(null)
    setHover(null)
    board.current?.focus({ preventScroll: true })
  }

  function turn() {
    if (!canRotate || !piece) return
    const angle = (pick.angle + 1) % variants(piece).length
    const rotated = form(piece, angle)
    setPick({ ...pick, angle, at: at < 0 ? -1 : Math.min(col, SIZE - rotated.w) + SIZE * Math.min(row, SIZE - rotated.h) })
    setHover(null)
    setAnswer(null)
  }

  function keys(event: KeyboardEvent<HTMLDivElement>) {
    if (paused || event.ctrlKey || event.metaKey || event.altKey) return
    const key = event.key.toLowerCase()
    if (panel) {
      if (key === "escape") {
        event.stopPropagation()
        closePanel()
      }
      return
    }
    if (blocked || !shape) return
    const dx = Number(key === "arrowright") - Number(key === "arrowleft")
    const dy = Number(key === "arrowdown") - Number(key === "arrowup")
    if (dx || dy) {
      const x = Math.min(SIZE - shape.w, Math.max(0, at < 0 ? 0 : col + dx))
      const y = Math.min(SIZE - shape.h, Math.max(0, at < 0 ? 0 : row + dy))
      setPick({ ...pick, at: x + y * SIZE })
      setHover(null)
      if (answer === "refused") setAnswer(null)
      board.current?.focus({ preventScroll: true })
    } else if (key === "r") turn()
    else if (key === "h") hint()
    else if (["1", "2", "3"].includes(key)) select(Number(key) - 1)
    else if (key === "escape") {
      setHover(null)
      setPick({ ...pick, at: -1 })
    } else return
    event.preventDefault()
    event.stopPropagation()
  }

  function locate(event: PointerEvent, active: DockDrag) {
    const rect = board.current?.getBoundingClientRect()
    const item = round.tray[active.slot]
    if (!rect || !item) return -1
    const s = form(item, active.angle)
    const x = (event.clientX - rect.left) * SIZE / rect.width
    const y = (event.clientY - rect.top) * SIZE / rect.height
    if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) return -1
    // A tap anywhere inside the suggested silhouette accepts that placement.
    const cell = Math.floor(x) + Math.floor(y) * SIZE
    if (!active.fromTray && pick.at >= 0 && s.cells.includes(cell - pick.at) && fits(round.grid, s, pick.at)) return pick.at
    const left = Math.max(0, Math.min(SIZE - s.w, Math.floor(x - (s.w - 1) / 2)))
    const top = Math.max(0, Math.min(SIZE - s.h, Math.floor(y - (s.h - 1) / 2)))
    return left + top * SIZE
  }

  function start(event: PointerEvent<HTMLButtonElement>, slot?: number) {
    if (blocked || event.button !== 0 || !event.isPrimary) return
    const index = slot ?? pick.slot
    const item = round.tray[index]
    if (!item) return
    const active = { id: event.pointerId, slot: index, angle: index === pick.slot ? pick.angle : item.angle, fromTray: slot !== undefined }
    drag.current = active
    event.currentTarget.setPointerCapture(event.pointerId)
    if (active.fromTray) select(index)
    else setHover(locate(event, active))
  }

  function move(event: PointerEvent<HTMLButtonElement>) {
    if (blocked || !event.isPrimary) return
    const active = drag.current
    if (active && active.id === event.pointerId) setHover(locate(event, active))
    else if (event.currentTarget === board.current && event.pointerType === "mouse" && !event.buttons)
      setHover(locate(event, { ...pick, id: event.pointerId, fromTray: false }))
  }

  function cancel() {
    drag.current = null
    setHover(null)
  }

  function drop(event: PointerEvent<HTMLButtonElement>) {
    const active = drag.current
    if (!active || active.id !== event.pointerId) return
    const pos = locate(event, active)
    cancel()
    if (pos >= 0) place({ ...active, at: pos })
  }

  const pointer = { onPointerMove: move, onPointerUp: drop, onPointerCancel: cancel, onLostPointerCapture: cancel }
  const lineCount = feedback?.waves.reduce((n, wave) => n + wave.lines, 0) ?? 0
  const combo = feedback && feedback.waves.length > 1 ? count(l.cascade, feedback.waves.length) + " · " : ""
  const message = finished ? (won ? l.cleared : l.retry) :
    answer === "refused" ? l.empty :
    pick.at >= 0 && hover === null && legal ? l.outline :
    lineCount && feedback ? combo + "+" + count(l.points, feedback.points) :
    piece?.star ? l.star : l.pick
  const progress = isDaily
    ? l.dailyProgress.replace("{lines}", String(round.lines)).replace("{target}", String(TARGET))
      .replace("{left}", String(Math.max(0, LIMIT - turns(round))))
    : count(l.level, level(round)) + " · " + count(l.lines, round.lines)
  const endTitle = won ? l.delivered : isDaily && turns(round) >= LIMIT ? l.noPieces : l.full

  return <div className={css.root} lang={gameLocale(locale)} dir="ltr" onKeyDown={keys} inert={paused} data-paused={paused}>
    <div className={css.top}>
      <div className={css.tabs}>
        <Button variant="native" size="unstyled" type="button" aria-disabled={!!panel} tabIndex={panel ? -1 : undefined} aria-pressed={!isDaily} onClick={() => changeMode("classic")}>
          {l.classic}
        </Button>
        <Button variant="native" size="unstyled" type="button" aria-disabled={!!panel} tabIndex={panel ? -1 : undefined} aria-pressed={isDaily} onClick={() => changeMode("daily")}>
          <Icon name="calendar" />{l.daily}{game.solved && " ✓"}
        </Button>
      </div>
      <Button variant="native" size="unstyled" type="button" aria-label={help} title={help} aria-disabled={!!panel} tabIndex={panel ? -1 : undefined} onClick={() => openPanel("help")}><Icon name="help" /></Button>
      <Button variant="native" size="unstyled" type="button" aria-label={restart} title={restart} aria-disabled={!!panel} tabIndex={panel ? -1 : undefined} onClick={() => openPanel("restart")}><Icon name="restart" /></Button>
    </div>

    <div className={css.scene}>
      <Harbor />
      <div className={css.score}>
        <strong aria-label={count(l.score, round.score)}>{round.score.toLocaleString(gameLocale(locale))}</strong>
        <span dir="auto"><Icon name="trophy" />{l.best} {best}</span>
      </div>
      <div className={css.frame}>
        <Button variant="native" size="unstyled" type="button" ref={board} data-arcade-grid="" className={css.board} aria-disabled={blocked} tabIndex={blocked ? -1 : 0}
          aria-label={l.grid + " " +
            (at < 0 ? "" : (row + 1) + ", " + (col + 1) + (legal ? " ✓" : " ×"))}
          {...pointer} onPointerDown={e => start(e)} onPointerLeave={() => { if (!drag.current) setHover(null) }}
          onClick={e => { if (e.detail === 0) place({ ...pick, at }) }}>
          {round.grid.map((value, i) => {
            const index = shape && at >= 0 ? shape.cells.indexOf(i - at) : -1
            return <span key={i} className={css.cell} data-fit={index < 0 ? undefined : !!legal}>
              {value > 0 && <Tile value={value} />}
              {index >= 0 && piece && !value && <Tile value={cargo(piece, index)} />}
            </span>
          })}
          {feedback?.waves.map((wave, n) => wave.removed.map(hit =>
            <span className={css.burst} key={round.moves.length + "-" + n + "-" + hit.at}
              data-column={hit.at % SIZE} data-row={Math.floor(hit.at / SIZE)} data-wave={n}>
              <Tile value={hit.value} />
            </span>))}
        </Button>
        {covered && <div className={css.panel} dir="auto" key={panel ?? "result"}>
          {panel === "help" ? <>
            <strong>{help}</strong>
            <p>{l.place}</p>
            <p>{l.rules}</p>
            <p>{isDaily ? l.dailyGoal : l.classicGoal}</p>
            <small>{l.keys}<br />{l.arrows}</small>
            <Button variant="native" size="unstyled" type="button" autoFocus tabIndex={0} onClick={closePanel}>{l.gotIt}</Button>
          </> : panel === "restart" ? <>
            <strong>{l.confirm}</strong>
            <p>{l.keep}</p>
            <Button variant="native" size="unstyled" type="button" onClick={reset}>{restart}</Button>
            <Button variant="native" size="unstyled" type="button" autoFocus tabIndex={0} onClick={closePanel}>{l.cancel}</Button>
          </> : <>
            <Icon name="trophy" />
            <strong>{endTitle}</strong>
            <p>{count(l.points, round.score)} · {count(l.lines, round.lines)}</p>
            <Button variant="native" size="unstyled" type="button" autoFocus tabIndex={0} onClick={reset}>{again}</Button>
          </>}
        </div>}
      </div>
    </div>

    <div className={css.tray}>
      {round.tray.map((item, index) =>
        <Button variant="native" size="unstyled" type="button" key={index} aria-label={count(l.piece, index + 1)}
          aria-pressed={pick.slot === index && !!item} aria-disabled={!item || blocked} tabIndex={!item || blocked ? -1 : undefined} {...pointer}
          onPointerDown={e => start(e, index)} onClick={e => { if (!e.detail) select(index) }}>
          {item && <Mini piece={item} angle={pick.slot === index ? pick.angle : item.angle} />}
        </Button>)}
      <Button variant="native" size="unstyled" type="button" aria-disabled={!canRotate} tabIndex={canRotate ? undefined : -1} onClick={turn} title={withShortcut(rotate, "R")}>
        <Icon name="rotate" />{rotate}
      </Button>
    </div>
    <div className={css.footer}>
      <span className={css.avatar} aria-hidden="true">{companion.avatar}</span>
      <div aria-live="polite" dir="auto">
        <b>{!isDaily && turns(round) === 0 ? l.instructions : progress}</b>
        <span>{keeping === "session" ? l.saveError : message}</span>
      </div>
      <Button variant="native" size="unstyled" type="button" title={withShortcut(companion.name + " · " + hintLabel, "H")}
        aria-label={companion.name + " · " + hintLabel} aria-disabled={blocked || !hintAvailable} tabIndex={blocked || !hintAvailable ? -1 : undefined} onClick={hint}>
        <Icon name="hint" />{hintLabel}
      </Button>
    </div>
  </div>
}
