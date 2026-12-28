"use client"

import { Choice } from "../../Choice"
import { Button } from "@/components/ui/button"
import { readSave, writeSave } from "../../saves.ts"
import { useRef, useState } from "react"
import type { ArcadeStage } from "../../api.ts"
import { advance, done, gold, guide, limits, pairs, restore, start, won, type MemoryProgress } from "./logic.ts"
import { Back, Grove, Picture } from "./art.tsx"
import css from "./memory.module.css"
import { gameLocale } from "../../gameLocale.ts"
import { memoryCopy } from "./copy.ts"

export default function Fireflies(props: ArcadeStage) {
  return <Clearing {...props} key={props.storageKey}/>
}
function Clearing({ locale, paused, companion, saves, onResult, sound, onMood }: ArcadeStage) {
  const lang = gameLocale(locale)
  const l = memoryCopy(lang)
  const grid = useRef<HTMLDivElement>(null)
  const nextButton = useRef<HTMLButtonElement>(null)
  const [game, setGame] = useState(() => {
    return restore(readSave(saves))
  })
  const { round, best } = game
  const { level, open, deck, matched, guided, score, tries, streak } = round
  const columns = deck.length === 20 ? 5 : 4
  const end = done(round)
  const success = won(round)
  const complete = level === limits.length-1
  const canHelp = !end && open.length === 1 && !guided
  const { again, level: label, restart, help, hidden } = l
  const count = matched.length/2
  const last = matched[matched.length-1]
  const message = end ? (success ? (complete ? l.forest : l.clearing) : l.lost)
    : open.length === 2 ? l.miss
    : open.length === 1 ? (deck[open[0]] === gold ? l.gold : l.twin)
    : deck[last] === gold ? l.bonus
    : count === 0 ? l.start
    : streak > 1 ? l.streak.replace("#", String(streak))
    : streak === 0 ? l.found
    : l.keep
  const card = (i: number) => grid.current?.querySelectorAll<HTMLButtonElement>("button")[i]
  function save(progress: MemoryProgress) {
    setGame(progress)
    writeSave(saves, JSON.stringify(progress))
  }
  function changeLevel(i: number) {
    if (paused) return
    save({ round: start(i), best })
    card(0)?.focus({ preventScroll: true })
    sound("pop")
  }
  function flip(i: number) {
    if (paused) return
    const next = advance(game, i)
    if (next === game) return
    const r = next.round
    save(next)
    if (i === guide) onMood?.("thinking")
    if (done(r)) {
      nextButton.current?.focus({ preventScroll: true })
      sound(won(r) ? "win" : "pop")
      onResult({ score: r.score, level: level+1, won: won(r), mode: "campaign" })
    } else {
      if (i === guide) card(r.deck.findIndex((_, n) => !r.matched.includes(n)))?.focus({ preventScroll: true })
      const celebrate = r.matched.length > matched.length && !(i === guide && onMood)
      sound(celebrate ? "spark" : "pop")
    }
  }

  return <div className={css.game} inert={paused} data-paused={paused} role="group" lang={lang} dir="ltr" aria-label={l.title}>
    <div className={css.grove}><Grove season={Math.floor(level/5)}/></div>
    <div className={css.top}>
      <label>{label} {level+1}/{limits.length} ▾
        <Choice label={label} value={level} onChange={changeLevel} className={css.levels} options={limits.slice(0,best.length+1)
          .map((_,i)=>({value:i,label:label+" "+(i+1)+(best[i]?"  ✓  "+l.points(best[i]):"")}))}/>
      </label>
      <span>{l.points(score)}</span>
      <Button variant="native" size="unstyled" title={restart} aria-label={restart} onClick={()=>changeLevel(level)}>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 4v6h6M3 10a9 9 0 1 1 2 8"/>
        </svg>
      </Button>
    </div>
    <div className={css.stats}>
      <span>{l.pairs.replace("#", count + "/" + pairs(level))}</span>
      <span data-low={tries<=2}>{l.remaining(tries)}</span>
    </div>
    <div className={css.track}>
      {Array.from({ length:pairs(level) }, (_,i)=><i key={i} data-glow={i<count}/>)}
    </div>
    <div className={css.cards} data-compact={deck.length === 16} data-columns={columns} ref={grid}>
      {deck.map((v,i)=>{
        const found = matched.includes(i)
        const shown = found || open.includes(i)
        const unavailable = found || end || (open.length===1 && open[0]===i)
        const name = shown ? l.symbols[v] : hidden
        return <Button variant="native" size="unstyled" key={i} aria-label={`${i+1} · ${name}${found?" ✓ " + l.matched:""}`}
          aria-disabled={unavailable} data-card={found?"found":shown?"face":"back"} data-gold={shown && v===gold}
          onClick={()=>flip(i)}
          onKeyDown={e=>{
            if (paused || end || e.ctrlKey || e.metaKey || e.altKey) return
            const offsets: Record<string,number> = { ArrowUp:-columns, ArrowDown:columns, ArrowLeft:-1, ArrowRight:1 }
            const delta = offsets[e.key]
            if (!delta) return
            e.preventDefault()
            e.stopPropagation()
            card((i+delta+deck.length)%deck.length)?.focus({ preventScroll:true })
          }}>
          {shown ? <Picture index={v}/> : <Back/>}
        </Button>
      })}
    </div>
    <div className={css.info} dir="auto" role="status">{message}</div>
    <Button variant="native" size="unstyled" className={css.action} data-ready={canHelp || end} aria-disabled={!end && !canHelp}
      ref={nextButton} onClick={()=>{
        if (end) changeLevel(success ? (complete?0:level+1) : level)
        else if (canHelp) flip(guide)
      }}>
      {end ? <>
        <strong>{success && !complete ? l.next : again} →</strong>
        <small>{best[level] ? l.best+" "+l.points(best[level]) : l.points(score)}</small>
      </> : <>
        <span className={css.avatar}>{companion.avatar}</span>
        <span className={css.copy}><strong>{companion.name}</strong>
          <small dir="auto">{guided ? l.used : canHelp ? help : l.pick}</small>
        </span>
        <span className={css.badge}>{guided?"✓":"×1"}</span>
      </>}
    </Button>
  </div>
}
