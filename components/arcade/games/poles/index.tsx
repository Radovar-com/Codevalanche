"use client"

import { Choice } from "../../Choice"
import { Button } from "@/components/ui/button"
import { readSave, writeSave } from "../../saves.ts"
import { useMemo, useRef, useState } from "react"
import type { ArcadeStage } from "../../api.ts"
import { gameCopy, gameLocale, textDirection } from "../../gameLocale.ts"
import { strings } from "./copy.ts"
import { Gate, Special, Spirit, Twilight } from "./art.tsx"
import { directions, lit, solve, won, type PolesDirection } from "./logic.ts"
import { levels } from "./levels.ts"
import { Undo, undoShortcut } from "../../Undo.tsx"
import { fresh, move, moveLimit, replay, restore, score, undoLast, type PolesProgress } from "./progress.ts"
import css from "./poles.module.css"

const arrows = ["ArrowLeft","ArrowRight","ArrowUp","ArrowDown"]
const symbols = ["←","→","↑","↓"]
const order: PolesDirection[] = [0,2,3,1]
const place = (i: number) => ({ "data-column": i%6, "data-row": Math.floor(i/6) })
const icons = {
  reset: "M3 4v6h6M3 10a9 9 0 1 1 2 8",
  hint: "M9 17c0-4-4-4-4-9a7 7 0 0 1 14 0c0 5-4 5-4 9Zm1 4h4",
  arrow: "M20 12H4m7-7-7 7 7 7"
}
function Icon({ name, d=0 }: { name: keyof typeof icons; d?: PolesDirection }) {
  return <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={icons[name]} transform={`rotate(${[0,180,90,-90][d]} 12 12)`}/>
  </svg>
}

export default function Poles(props: ArcadeStage) {
  return <Campaign key={props.storageKey} {...props}/>
}

function Campaign({ saves, locale, paused, companion, sound, onMood, onResult }: ArcadeStage) {
  const language = gameLocale(locale)
  const l = gameCopy(language, strings)
  const { undo, restart, suggest, rules } = l
  const dir = textDirection(language)
  const num = useMemo(() => new Intl.NumberFormat(language, { useGrouping: false }).format, [language])
  // Keep the order of coordinates and counts independent of the surrounding script.
  const sequence = (s: string) => dir === "rtl" ? "\u2066" + s + "\u2069" : s
  const pair = (a: number, b: number, separator = " / ") => sequence(num(a) + separator + num(b))
  const [game, setGame] = useState(() => {
    return restore(readSave(saves))
  })
  const [hint, setHint] = useState<PolesDirection | "undo" | "blocked" | null>(null)
  const [page, setPage] = useState<"board" | "help">("board")
  const help = page === "help"
  const area = useRef<HTMLDivElement>(null)
  const { level, path, best } = game
  const b = levels[level]
  const p = useMemo(() => replay(level, path)!, [level, path])
  const minimums = useMemo(() => levels.slice(0, best.length + 1).map(stage => solve(stage)!.length), [best.length])
  const par = minimums[level]
  const win = won(b, p)
  const final = level === levels.length - 1
  const moves = path.length
  const canUndo = !paused && !help && !win && !!moves && !game.undone
  const names = [l.left, l.right, l.up, l.down]
  const tips = [l.tryLeft, l.tryRight, l.tryUp, l.tryDown]
  const limited = moves >= moveLimit
  const note = win ? (moves === par ? l.perfect : l.together) + " · " + l.points.replace("{n}", num(score(level, moves, par)))
    : limited ? l.limited
    : hint === "blocked" ? l.blocked
    : hint === "undo" ? (game.undone ? restart : l.deadEnd)
    : hint !== null ? tips[hint] + " " + sequence(symbols[hint])
    : !lit(b,p) ? (b.tiles.includes("|") ? l.bridge : l.stars)
    : b.portals.length ? l.portals
    : moves === 0 && level === 0 ? l.intro
    : l.gaps

  function save(next: PolesProgress) {
    setHint(null)
    setPage("board")
    setGame(next)
    writeSave(saves, JSON.stringify(next))
  }
  function focus() { area.current?.focus({ preventScroll: true }) }
  function go(to: number) {
    if (paused) return
    save({ level: to, path: "", best })
    focus()
    sound("pop")
  }
  function act(d: PolesDirection) {
    if (paused || win || help) return
    const next = move(game, d)
    if (game === next) { setHint("blocked"); return }
    const after = replay(level, next.path)!
    save(next)
    if (won(b, after)) {
      focus()
      sound("win")
      onResult({ score: score(level, next.path.length, par), level: level+1, won: true, mode: "campaign" })
    } else sound(after.stars !== p.stars || after.sun === b.sunGate || after.moon === b.moonGate ? "spark" : "pop")
  }
  function back() {
    if (!canUndo) return
    save(undoLast(game))
    sound("pop")
  }
  function showHint() {
    if (paused || win || help) return
    const solution = solve(b, p)
    setHint(solution ? directions[Number(solution[0])] : "undo")
    // The host treats spark as a celebration, even on a muted device.
    onMood?.("thinking")
    sound(onMood ? "pop" : "spark")
  }

  return <div ref={area} className={css.game} tabIndex={0} inert={paused} data-paused={paused}
    role="group" lang={language} dir="ltr" aria-label={l.group}
    onKeyDown={e => {
      if (paused || e.target instanceof HTMLSelectElement || undoShortcut(e, back) || e.altKey || e.ctrlKey || e.metaKey) return
      const d = arrows.indexOf(e.key)
      if (e.key === "Escape" && help) { e.preventDefault(); e.stopPropagation(); setPage("board"); focus(); return }
      if (help) return
      if (d >= 0 || e.key === "Backspace") {
        e.preventDefault()
        e.stopPropagation()
        if (!e.repeat) { if (d < 0) back(); else act(directions[d]) }
      }
    }}>
    <div className={css.sky}><Twilight chapter={Math.floor(level/10)}/></div>
    <div className={css.head}>
      <label dir={dir}>{l.level} {pair(level+1, levels.length, "/")} ▾
        <Choice label={l.level} value={level} onChange={go} className={css.levels} options={levels.slice(0,best.length+1)
          .map((_, i)=>({ value: i, label: l.level+" "+num(i+1)+(best[i] ? "  ✓  "+pair(best[i].length, minimums[i]) : "") }))}/>
      </label>
      <span dir={dir} title={l.movesTitle}>{l.moves.replace("{n}", pair(moves, par))}</span>
      <Button variant="native" size="unstyled" title={restart} aria-label={restart} onClick={()=>go(level)}><Icon name="reset"/></Button>
    </div>
    <div className={css.grid} role="img" aria-label={
      l.board.replace("{sun}", pair(p.sun+1, b.sunGate+1, " → ")).replace("{moon}", pair(p.moon+1, b.moonGate+1, " → "))}>
      {Array.from(b.tiles, (tile,i)=>tile === "#" ? null : <div key={i} className={css.tile} {...place(i)}>
        {tile==="S" || tile==="M" ? <Gate moon={tile==="M"}/> :
          tile==="o" || tile==="|" || (tile==="*" && !(p.stars & (1<<b.stars.indexOf(i)))) ?
            <Special tile={tile} unlocked={lit(b,p)}/> : null}
      </div>)}
      {[p.sun, p.moon].map((at,i)=><div key={i} className={css.spirit} {...place(at)}
        data-home={at === (i ? b.moonGate : b.sunGate)}><Spirit moon={!!i}/></div>)}
    </div>
    <div className={css.guide}>
      <Button variant="native" size="unstyled" aria-expanded={help} onClick={()=>{ if (!paused) setPage(help ? "board" : "help") }} title={companion.name+" · "+rules} aria-label={companion.name+" · "+rules}>
        {companion.avatar}<b>?</b>
      </Button>
      <div role="status" dir={dir}>{note}</div>
    </div>
    {help && <div className={css.help} dir={dir}>
      <strong><bdi>{companion.name}</bdi> · {rules}</strong>
      <p>{l.movement}</p>
      <p>{l.goal}</p>
      <p>{l.movesHelp} · {pair(moves, par)}{best[level] && " · "+l.best.replace("{n}", num(best[level].length))}</p>
    </div>}
    <div className={css.keys}>
      {help ? <Button variant="native" size="unstyled" className={css.next} onClick={()=>{ setPage("board"); focus() }}>{l.back}</Button> :
        win ? <Button variant="native" size="unstyled" className={css.next} onClick={()=>go(final?0:level+1)}>
          {final ? l.again : l.next} →
        </Button> : <>
          <Undo locale={locale} label={undo} available={canUndo} highlight={canUndo && hint==="undo"} onUndo={back}/>
          {order.map(d=><Button variant="native" size="unstyled" key={d} title={names[d]} aria-label={names[d]} data-lit={hint===d} onClick={()=>act(d)}><Icon name="arrow" d={d}/></Button>)}
          <Button variant="native" size="unstyled" title={suggest} aria-label={suggest} onClick={showHint}><Icon name="hint"/></Button>
        </>}
    </div>
  </div>
}
