"use client"

import { Button } from "@/components/ui/button"
import { readSave, writeSave } from "../../saves.ts"
import "../../art-palette.css"
import { useRef, useState, type KeyboardEvent } from "react"
import type { ArcadeStage } from "../../api.ts"
import { gameCopy, gameLocale } from "../../gameLocale.ts"
import { strings } from "./copy.ts"
import { advance, encode, lastExpedition, maximum, newRun, restore, strike, wish, type DiceAction, type DiceRun } from "./hunt.ts"
import { Face, Scene } from "./Scene.tsx"
import c from "./hunt.module.css"

export default function DiceHunt(props: ArcadeStage) {
  return <Expedition key={props.storageKey} {...props}/>
}

function Expedition({ companion, saves, paused, locale, onResult, onMood, sound }: ArcadeStage) {
  const l = gameCopy(locale, strings)
  const hands = ["", l.singles, l.pair, l.twoPairs, l.three, l.full, l.straight, l.four, "", "", l.five]
  const [run, setRun] = useState(() => {
    return restore(readSave(saves))
  })
  const current = useRef(run)
  const root = useRef<HTMLDivElement>(null)
  const [panel, setPanel] = useState<"help" | "restart" | null>(null)
  const [hit, setHit] = useState(0)
  const s = run.state
  const q = strike(s)
  const aid = wish(s)
  const max = maximum(s.expedition, s.enemy)
  const locked = s.held.every(Boolean)
  const target = [l.dragon, l.owl, l.king][s.enemy]
  const weakness = [l.sixes, l.fullStraight, l.fourPlus][s.enemy]
  const powers = {
    echo: [l.echo, l.echoEffect],
    fire: [l.fire, l.fireEffect],
    luck: [l.luck, l.luckEffect],
    heal: [l.heal, l.healEffect]
  }
  const wishLabel = l.wish
  const hint = q.damage >= s.hp ? l.finish :
    !s.rolls ? l.out :
    locked ? l.release :
    s.expedition === 1 && !run.history && s.held.join() === "true,true,true,true,false"
      ? l.first :
      l.hold

  function save(next: DiceRun) {
    current.current = next
    setRun(next)
    writeSave(saves, encode(next))
  }

  function show(next: typeof panel) {
    if (paused) return
    setPanel(next)
    if (next === "help") onMood?.("thinking")
    root.current?.focus({ preventScroll: true })
  }

  function begin(next = false) {
    if (paused) return
    save(newRun(Math.min(lastExpedition, s.expedition + Number(next)), run.best))
    setHit(0)
    show(null)
    sound("pop")
  }

  function act(action: DiceAction) {
    if (paused || panel) return
    if (action === "roll" && (!s.rolls || locked)) return
    if (action === "wish" && !aid) return
    const before = current.current
    const next = advance(before, action)
    if (next === before) return
    save(next)
    const after = next.state
    const done = action === "attack" && after.phase !== "fight"
    if (action === "attack") setHit(strike(before.state).damage)
    else if (typeof action !== "number") setHit(0)
    if (after.phase !== before.state.phase || action === "wish" || (action === "roll" && !after.rolls)) root.current?.focus({ preventScroll: true })
    if (done) onResult({ score: after.points, level: (after.expedition - 1) * 3 + after.enemy + 1, won: after.hp === 0, mode: "campaign" })
    if (action === "roll" && strike(after).base > strike(before.state).base) onMood?.("happy")
    sound(done && after.hp === 0 ? "win" : action === "attack" || action === "wish" ? "spark" : "pop")
  }

  function key(e: KeyboardEvent) {
    if (paused || e.ctrlKey || e.metaKey || e.altKey || e.repeat) return
    const k = e.key.toLowerCase()
    if (k === "escape" && panel) {
      e.stopPropagation()
      show(null)
      return
    }
    if (panel || s.phase !== "fight") return
    const action = /^[1-5]$/.test(k) ? Number(k) - 1 as DiceAction :
      k === "r" ? "roll" : k === "a" ? "attack" : k === "w" ? "wish" : null
    if (action === null) return
    e.preventDefault()
    e.stopPropagation()
    act(action)
  }

  const restart = l.restartLabel
  const help = l.help
  const back = <Button variant="native" size="unstyled" className={c.primary} onClick={() => show(null)}>{l.back}</Button>
  return <div ref={root} tabIndex={0} role="group" aria-label={l.title} lang={gameLocale(locale)} dir="ltr" className={c.hunt}
    onKeyDown={key} inert={paused} data-paused={paused}>
    <div className={c.head}>
      <div className={c.line}><b>{target}</b><span>{l.battle} {s.enemy + 1}/3</span></div>
      <div className={c.line}>
        <progress className={c.health} max={max} value={s.hp} aria-hidden="true"/>
        <strong>{s.hp} / {max}</strong>
      </div>
    </div>
    <div className={c.arena}>
      <Scene enemy={s.enemy}/>
      <div className={c.hero} aria-hidden="true">{companion.avatar}</div>
      <span className={c.heroName} title={companion.name}>{companion.name}</span>
      <span className={c.weak} data-active={q.weak}>✦ <bdi>{weakness}</bdi> <bdi dir="ltr">+{[10, 30, 50][s.enemy]}</bdi></span>
      {hit > 0 && <span key={run.history} className={c.hit}>−{hit}</span>}
    </div>
    <div className={c.status}>
      <span role="img" aria-label={l.hearts.replace("{n}", String(s.life))} className={c.hearts}>
        {Array.from({ length: s.boon === "heal" ? 6 : 4 }, (_, i) =>
          <svg key={i} viewBox="0 0 20 20" aria-hidden="true"><path fill={i < s.life ? "var(--arc-art-red-27)" : "var(--arc-art-magenta-16)"} stroke={i < s.life ? "var(--arc-art-red-48)" : "var(--arc-art-magenta-24)"} d="M10 18C7 15 1 11 1 6A5 5 0 0 1 10 3A5 5 0 0 1 19 6C19 11 13 15 10 18Z"/></svg>)}
      </span>
      <span>{s.power ? powers[s.power][0] : l.expedition.replace("{n}", String(s.expedition))}{s.boon && " + " + powers[s.boon][0]}</span>
      <b>★ {s.points}</b>
    </div>
    <div className={c.play} aria-live="polite">
      {panel === "help" ? <div className={c.panel}>
        <b>{help}</b>
        <p dir="auto">{l.controls}</p>
        <p dir="auto">{l.rules}</p>
        <p dir="auto">{l.wishHelp.replace("{name}", () => companion.name)}</p>{back}
      </div> : panel === "restart" ? <div className={c.panel}>
        <b>{l.confirm}</b><p dir="auto">{l.restartNote}</p>
        <div className={c.actions}>{back}<Button variant="native" size="unstyled" onClick={() => begin()}>{l.restart}</Button></div>
      </div> : s.phase === "reward" ? <div className={c.panel}>
        <b>{l.choose}</b>
        <p dir="auto">{l.keep}</p>
        <div className={c.actions}>
          {(s.enemy === 0 ? ["echo", "fire"] as const : ["luck", "heal"] as const).map(power =>
            <Button variant="native" size="unstyled" key={power} className={c.gift} onClick={() => act(power)}>✦ {powers[power][0]}<small>{powers[power][1]}</small></Button>)}
        </div>
      </div> : s.phase !== "fight" ? <div className={c.panel}>
        <b>{s.phase === "won" ? l.won : l.over}</b>
        <p dir="auto">{l.points.replace("{n}", String(s.points))} · {l.battle} {s.enemy + 1}/3</p>
        <Button variant="native" size="unstyled" className={c.primary} onClick={() => begin(s.phase === "won")}>{s.phase === "won" && s.expedition < lastExpedition ?
          l.expedition.replace("{n}", String(s.expedition + 1)) : l.again}</Button>
      </div> : <>
        <div className={c.tray}>
          {s.dice.map((v, i) => <Button variant="native" size="unstyled" key={i} className={c.die} aria-label={l.die.replace("{n}", String(i + 1)) + " · " + v}
            aria-pressed={s.held[i]} onClick={() => act(i as DiceAction)}>
            <span key={s.held[i] ? "held" : run.history} className={v === 1 ? c.one : undefined}><Face value={v}/></span>
            {s.held[i] && <i aria-hidden="true">✓</i>}
          </Button>)}
        </div>
        <div className={c.combo}><b>{hands[q.base]}</b>
          <strong>{q.sum} × {q.mult}{q.bonus ? " + " + q.bonus : ""} = {q.damage}</strong>
        </div>
        <div className={c.hint}>{hint}</div>
        <div className={c.actions}>
          <Button variant="native" size="unstyled" aria-disabled={!s.rolls || locked} onClick={() => act("roll")}>
            <svg viewBox="0 0 24 24"><path d="M3 11a9 9 0 1 1 2 7M3 4v7h7"/></svg>{l.reroll} · {s.rolls}
          </Button>
          <Button variant="native" size="unstyled" className={c.primary} onClick={() => act("attack")}>
            <svg viewBox="0 0 24 24"><path d="M4 20L20 4M9 10L16 3H21V8L14 15M4 11L13 20M3 18L6 21"/></svg>{l.attack} · {q.damage}
          </Button>
        </div>
      </>}
    </div>
    <div className={c.foot}>
      <span>{l.best} {run.best}</span>
      <Button variant="native" size="unstyled" className={c.magic} aria-disabled={!aid || !!panel} title={companion.name + " · " + wishLabel} onClick={() => act("wish")}>
        ✦ {wishLabel} {aid ? "→ " + aid.damage : s.wish ? "" : "✓"}
      </Button>
      <Button variant="native" size="unstyled" aria-label={help} title={help} onClick={() => show(panel === "help" ? null : "help")}>?</Button>
      <Button variant="native" size="unstyled" aria-label={restart} title={restart} onClick={() => show(panel === "restart" ? null : "restart")}>↻</Button>
    </div>
  </div>
}
