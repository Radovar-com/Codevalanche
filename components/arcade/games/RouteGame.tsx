import { Button } from "@/components/ui/button"
import type { Keeping } from "../saves.ts"
import { useMemo, useRef, useState, type ReactNode } from "react"
import type { ArcadeStage } from "../api.ts"
import { gameLocale, textDirection } from "../gameLocale.ts"
import { Undo, undoShortcut } from "../Undo.tsx"
import type { routeProgress, RouteRound, RouteRules, RouteStage } from "./routeProgress.ts"

type RouteText = "title" | "level" | "points" | "best" | "rules" | "restart" | "goal" | "costs" | "perfectScore" |
  "change" | "confirm" | "back" | "won" | "lost" | "perfect" | "max" | "replay" | "again" | "offline"
type RouteView<Move, Stage, Round> = {
  stage: Stage; round: Round; moves: Move[]; undone: boolean; done: boolean; play(move: Move): void
}
type RouteFrame<Version extends string, Move, Stage extends RouteStage, Round extends RouteRound<Move>> = {
  props: ArcadeStage
  rules: RouteRules<Version, Move, Stage, Round>
  book: ReturnType<typeof routeProgress<Version, Move, Stage, Round>>
  copy: Record<RouteText, string>
  /** The third line of the rules, the only one that differs. */
  extraRule: string
  css: Readonly<Record<string, string>>
  choose(key: string): Move | undefined
  children(view: RouteView<Move, Stage, Round>): ReactNode
}

/** The frame of a delivery campaign: score, rules, undo, saves and result. Each game draws its own board inside. */
export function RouteGame<Version extends string, Move, Stage extends RouteStage, Round extends RouteRound<Move>>({
  props: { locale, saves, paused, sound, onResult, onMood }, rules: game, book, copy: l, extraRule, css: s, choose, children,
}: RouteFrame<Version, Move, Stage, Round>) {
  const { levels, replay, finished } = game
  const levelName = (n: number) => l.level.replace("{n}", String(n))
  const points = (n: number) => l.points.replace("{n}", String(n))
  const direction = textDirection(gameLocale(locale))
  const root = useRef<HTMLDivElement>(null)
  const [data, setData] = useState(() => book.load(saves))
  const [keeping, setKeeping] = useState<Keeping>("kept")
  const [panel, setPanel] = useState<"help" | "restart" | null>(null)
  const current = useRef(data)
  const { level, moves, records } = data
  const stage = useMemo(() => game.stage(level), [game, level])
  const round = replay(stage, moves)!
  const done = finished(stage, round)
  const won = done && round.delivered >= stage.goal
  const best = replay(stage, records[level - 1])?.score ?? 0
  function commit(value: typeof data) {
    current.current = value
    setData(value)
    setKeeping(book.save(saves, value) ? "kept" : "session")
  }
  function focusBoard() {
    root.current?.focus({ preventScroll: true })
  }
  function start(next: number) {
    if (paused || current.current !== data || next > Math.min(levels, records.length + 1)) return
    commit({ version: data.version, records, level: next, moves: [] })
    setPanel(null)
    focusBoard()
    sound("pop")
  }
  function play(choice: Move) {
    if (paused || done || panel || current.current !== data) return
    const next = game.advance(stage, round, choice)
    if (!next) return
    const end = finished(stage, next)
    const win = end && next.delivered >= stage.goal
    const updated = records.slice()
    if (win && next.score > best) updated[level - 1] = next.moves
    commit({ version: data.version, level, moves: next.moves, records: updated })
    focusBoard()
    if (end) onResult({ score: next.score, level, won: win, mode: "campaign" })
    sound(win ? "win" : next.delivered > round.delivered ? "spark" : "pop")
  }
  const canUndo = !paused && !done && !panel && !!moves.length && !data.undone
  function undo() {
    if (!canUndo || current.current !== data) return
    const previous = book.undoLast(data, stage)
    if (previous === data) return
    commit(previous)
    focusBoard()
    sound("pop")
  }
  const { restart, rules } = l
  return <div ref={root} tabIndex={0} lang={locale} dir={direction} role="group" aria-label={l.title}
    className={s.game} inert={paused} data-paused={paused} data-undone={data.undone}
    onKeyDown={e => {
      if (paused || undoShortcut(e, undo) || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
      if (panel && e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        setPanel(null)
        focusBoard()
        return
      }
      if (panel || done) return
      const choice = choose(e.key)
      if (choice === undefined) return
      e.preventDefault()
      e.stopPropagation()
      if (!e.repeat) play(choice)
    }}>
    <div className={s.hud}>
      <strong>{levelName(level)}</strong>
      <b>{points(round.score)}</b>
      <span>{l.best} {best}</span>
      <Undo locale={locale} available={canUndo} onUndo={undo}/>
      <Button variant="native" size="unstyled" type="button" aria-label={rules} title={rules} onClick={() => {
        if (paused) return
        if (panel !== "help") onMood?.("thinking")
        setPanel(panel === "help" ? null : "help")
      }}>?</Button>
      <Button variant="native" size="unstyled" type="button" aria-label={restart} title={restart} onClick={() => done || !moves.length ? start(level) : setPanel("restart")}>
        <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 8a7 7 0 1 1 1 6M3 3v5h5"/></svg>
      </Button>
    </div>
    {panel ? <div className={s.panel}>
      {panel === "help" ? <>
        <strong>{rules}</strong>
        <p>{l.goal.replace("{n}", String(stage.goal))}</p>
        <p>{l.costs}</p>
        <p>{extraRule}</p>
        <p>{l.perfectScore} · {stage.perfect}</p>
        {records.length > 0 && <div className={s.levels}>
          {Array.from({ length: Math.min(levels, records.length + 1) }, (_, i) =>
            <Button variant="native" size="unstyled" key={i} type="button" disabled={level === i+1} aria-label={levelName(i+1)}
              onClick={() => start(i+1)}>{i+1}</Button>)}
        </div>}
        {records.length > 0 && <small>{l.change}</small>}
      </> : <>
        <strong>{l.confirm}</strong>
        <Button variant="native" size="unstyled" type="button" onClick={() => start(level)}>{restart}</Button>
      </>}
      <Button variant="native" size="unstyled" type="button" onClick={() => { setPanel(null); focusBoard() }}>{l.back}</Button>
    </div> : <>
      {children({ stage, round, moves, undone: !!data.undone, done, play })}
      {done && <div className={s.result} role="status">
        <strong>{won ? l.won : l.lost}</strong>
        <span>{points(round.score)} · {round.score === stage.perfect && won ? l.perfect : l.max.replace("{n}", String(stage.perfect))}</span>
        <div>
          <Button variant="native" size="unstyled" type="button" onClick={() => start(level)}>{l.replay}</Button>
          {won && <Button variant="native" size="unstyled" type="button" onClick={() => start(level === levels ? 1 : level + 1)}>
            {level === levels ? l.again : levelName(level+1)}
          </Button>}
        </div>
      </div>}
    </>}
    {keeping === "session" && <div role="status">{l.offline}</div>}
  </div>
}
