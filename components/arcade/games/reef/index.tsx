"use client"

import { Button } from "@/components/ui/button"
import { readSave, writeSave, type Keeping } from "../../saves.ts"
import "../../art-palette.css"
import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react"
import type { ArcadeStage } from "../../api.ts"
import { gameCopy, gameLocale } from "../../gameLocale.ts"
import { strings } from "./copy.ts"
import { Chest, Sea, Tile } from "./art.tsx"
import { Undo, undoShortcut } from "../../Undo.tsx"
import { form, hint, hue, levels, play, preview, replay, restore, start, stuck, undoLast, type ReefLog, type ReefMove } from "./engine.ts"
import styles from "./reef.module.css"

export default function Reef(props: ArcadeStage) {
  return <Expedition key={props.storageKey} {...props}/>
}

function Expedition({saves,paused,sound,onResult,onMood,companion,locale}:ArcadeStage) {
  const l = gameCopy(locale, strings)
  const language = gameLocale(locale)
  const count = (template: string, value: number) => template.replace("{n}", String(value))
  const [log,setLog] = useState(()=>{
    return restore(readSave(saves))
  })
  const {level,best,moves,slot,turns} = log
  const s = useMemo(()=>replay(level,moves)!,[level,moves])
  const blocked = useMemo(()=>!s.end && stuck(s),[s])
  const [focus,setFocus] = useState<number|null>(level===1 && !moves.length ? 24 : null)
  const [message,setMessage] = useState<"bad"|"tip"|"mix"|null>(null)
  const [page,setPage] = useState<"board"|"map">("board")
  const map = page==="map"
  const gameRoot=useRef<HTMLDivElement>(null)
  const ownsFocus=useRef(false)
  const drag = useRef<number|null>(null)
  // When the board becomes inert, keep keyboard control in the new view.
  // Compact mode can deliberately leave focus in the host's draft.
  useLayoutEffect(()=>{
    const root=gameRoot.current
    if (paused || map || s.end) drag.current=null
    if (paused) { ownsFocus.current=false; return }
    if (!root || !ownsFocus.current) return
    const doc=root.ownerDocument
    if (doc.activeElement!==doc.body && !root.contains(doc.activeElement)) return
    root.querySelector<HTMLElement | SVGSVGElement>(map || s.end ? "[data-panel]" : "[role=application]")?.focus({preventScroll:true})
  },[map,s.end,paused])
  const [keeping,setKeeping] = useState<Keeping>("kept")
  const rotation = turns[slot]
  const p = focus===null ? null : preview(s,slot,rotation,focus)
  const total = 3+Math.floor(level/5)
  const active = !paused && !map && !s.end
  const canUndo = active && !!moves.length && log.previous !== null
  const save = (next: ReefLog) => {
    setLog(next)
    setKeeping(writeSave(saves, JSON.stringify(next)) ? "kept" : "session")
  }
  function change(next: ReefLog) {
    if (paused) return
    setFocus(next.level===1 && !next.moves.length?24:null)
    setPage("board")
    setMessage(null)
    save(next)
  }
  function commit(move:ReefMove) {
    if (!active) return
    const next = play(s,move)
    if (!next) { setMessage("bad"); return }
    const records = best.slice()
    if (next.end==="won") records[level-1] = Math.max(best[level-1] || 0,next.score)
    const reset = move==="mix" || next.used%3===0
    change({level,best:records,moves:[...moves,move],previous:next.end ? null : {slot,turns},turns:reset?[0,0,0]:turns,
      slot:next.tray.findIndex(i=>i>=0)})
    if (next.end) onResult({level,score:next.score,won:next.end==="won",mode:"campaign"})
    sound(next.end==="won"?"win":next.cleared.length?"spark":"pop")
  }
  function select(index:number,angle=turns[index],at:number|null=null) {
    if (!active || s.tray[index]<0) return
    setFocus(at)
    setMessage(null)
    save({...log,slot:index,turns:turns.map((v,i)=>i===index?angle:v)})
  }
  function suggest() {
    if (!active) return
    onMood?.("thinking")
    const tip = hint(s)
    if (tip==="mix") setMessage("mix")
    else if (tip) { select(tip.slot,tip.rotation,tip.at); setMessage("tip") }
  }
  function undo() {
    if (!canUndo) return
    drag.current=null
    const last=moves[moves.length-1]
    change(undoLast(log))
    gameRoot.current?.querySelector<SVGSVGElement>("[data-board]")?.focus({preventScroll:true})
    if (last!=="mix") setFocus(last.at)
  }
  const rotate = ()=>select(slot,(rotation+1)%4,focus)
  const place = (at:number)=>commit({slot,rotation,at})
  // Any square in the suggested outline accepts that move, even on touch
  // where there is no hover and the user may cover the centre marker.
  const sticky = message==="tip" || (!moves.length && focus===24 && p?.valid)
  function anchor(e:PointerEvent<SVGSVGElement>) {
    const at=cell(e)
    return sticky && at!==null && p?.ids.includes(at) ? focus : at
  }
  function key(e:KeyboardEvent<SVGSVGElement>) {
    if (!active || e.altKey || e.ctrlKey || e.metaKey) return
    if (e.key.startsWith("Arrow")) setMessage(null)
    const v = focus??24
    const x = v%7
    switch (e.key.toLowerCase()) {
      case "arrowleft": setFocus(v-(x?1:0)); break
      case "arrowright": setFocus(v+(x<6?1:0)); break
      case "arrowup": setFocus(v>=7?v-7:v); break
      case "arrowdown": setFocus(v<42?v+7:v); break
      case " ": case "enter": if (!e.repeat) place(v); break
      case "r": rotate(); break
      case "h": suggest(); break
      case "z": if (!e.repeat) undo(); break
      case "1": case "2": case "3": select(Number(e.key)-1,undefined,v); break
      default: return
    }
    e.preventDefault()
    e.stopPropagation()
  }
  function cell(e:PointerEvent<SVGSVGElement>) {
    const b = e.currentTarget.getBoundingClientRect()
    const x = Math.floor((e.clientX-b.left)*7/b.width)
    const y = Math.floor((e.clientY-b.top)*7/b.height)
    return x>=0 && x<7 && y>=0 && y<7 ? y*7+x : null
  }
  const instructions = l.instructions
  const info = keeping==="session" ? l.offline :
    blocked || message==="mix" ? l.mix :
    message==="bad" ? l.bad :
    message==="tip" ? l.tip :
    sticky ? l.sticky :
    s.combo ? `${count(l.combo, s.combo)} · ${l.bonus}` : instructions
  const restart = l.restart
  const clue = l.clue
  const choose = l.choose
  const won = s.end==="won"
  return <div className={styles.reef} data-paused={paused} inert={paused} ref={gameRoot} lang={language} dir="ltr"
    onKeyDown={e=>{ if (!paused) undoShortcut(e, undo) }}
    onFocusCapture={()=>{ownsFocus.current=true}}
    onBlurCapture={e=>{if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) ownsFocus.current=false}}>
    <div inert={map || !!s.end}>
    <div data-hud="">
      <Button variant="native" size="unstyled" title={choose} aria-label={choose} onClick={()=>setPage(map?"board":"map")}>{count(l.reef, level)} ⌄</Button>
      <b aria-label={l.score}>✦ {s.score}</b>
      <span><svg width="25" height="25" viewBox="0 0 31 31"><Chest/></svg>{total-s.chests.length}/{total}</span>
    </div>
    <div data-sea="">
      <Sea/>
      <span data-count=""><b>{s.limit-s.used}</b>{l.left}</span>
      <svg data-board="" viewBox="0 0 217 217" role="application" tabIndex={active?0:-1}
        aria-label={instructions+" "+l.keys}
        onKeyDown={key} onFocus={()=>{if (active && focus===null) setFocus(24)}}
        onPointerDown={e=>{if (!active || !e.isPrimary || e.button!==0) return
          e.currentTarget.setPointerCapture(e.pointerId)
          drag.current=e.pointerId
          const at=anchor(e)
          if (at!==focus) setMessage(null)
          setFocus(at)
        }}
        onPointerMove={e=>{if (!active) return
          if (e.pointerId===drag.current) setFocus(anchor(e))
          else if (e.pointerType==="mouse" && !sticky) setFocus(cell(e))}}
        onPointerLeave={()=>{if (active && message!=="tip" && moves.length) setFocus(null)}}
        onPointerCancel={()=>{drag.current=null}}
        onLostPointerCapture={()=>{drag.current=null}}
        onPointerUp={e=>{
          const at=anchor(e)
          if (e.pointerId===drag.current && active && at!==null) place(at)
          drag.current=null
        }}>
        {s.grid.map((v,i)=>{
          const x=i%7*31,y=Math.floor(i/7)*31
          return <g key={i}>
            <rect x={x+1} y={y+1} width={29} height={29} rx={6} fill={i%2?"var(--arc-art-sky-10)":"var(--arc-art-sky-11)"} stroke="var(--arc-art-sky-22)" strokeWidth=".6"/>
            {s.chests.includes(i)?<g data-gold=""><Chest x={x} y={y}/></g>:v>=0?<Tile x={x} y={y} id={v}/>:null}
            {p?.ids.includes(i) && <>
              {p.valid && <g opacity=".58"><Tile x={x} y={y} id={hue(s.tray[slot])}/></g>}
              <rect x={x+2} y={y+2} width={27} height={27} rx={5} fill={p.valid?"none":"var(--arc-art-red-7)"}
                stroke={p.valid?"white":"var(--arc-art-red-46)"} strokeDasharray={p.valid?"4 3":undefined} strokeWidth="1.8"/>
            </>}
            {log.previous!==null && s.cleared.includes(i) && <circle key={moves.length} data-burst="" cx={x+15} cy={y+15} r="12" fill="var(--arc-art-yellow-104)"/>}
          </g>
        })}
        {p?.full.map(([first,second])=><rect key={first+"-"+second} x={first%7*31+1} y={Math.floor(first/7)*31+1}
          width={second-first===1?215:29} height={second-first===1?29:215} rx={6} fill="var(--arc-art-yellow-33)" stroke="var(--arc-art-yellow-40)" strokeWidth="2"/>)}
        {focus!==null && <circle cx={focus%7*31+15.5} cy={Math.floor(focus/7)*31+15.5} r={3} fill="white" stroke="var(--arc-art-sky-7)"/>}
      </svg>
    </div>
    <div data-tray="">
      {s.tray.map((id,i)=>{
        const q=id<0?null:form(id,turns[i])
        const unit=q?Math.min(16,42/q.h):0
        return <Button variant="native" size="unstyled" key={i} aria-disabled={!active || !q} aria-pressed={i===slot}
          aria-label={count(l.piece, i+1)} onClick={()=>select(i)}>
          {q?<svg viewBox="0 0 86 44" width="100%" height="100%">
            {q.cells.map(([x,y],j)=><Tile key={j} id={hue(id)} size={unit} x={43+(x-q.w/2)*unit} y={22+(y-q.h/2)*unit}/>)}
          </svg>:"✓"}
        </Button>
      })}
    </div>
    <Button variant="native" size="unstyled" data-guide="" aria-disabled={!active} onClick={suggest} title={companion.name+" · "+clue} aria-label={companion.name+" · "+clue}>
      <span data-avatar="">{companion.avatar}</span>
      <span aria-live="polite" dir="auto">{info}</span><b>{clue}</b>
    </Button>
    <div data-actions="">
      <Button variant="native" size="unstyled" aria-disabled={!active} onClick={rotate}>⟳ {l.rotate}</Button>
      <Button variant="native" size="unstyled" aria-disabled={!active || s.mixed} onClick={()=>{if (!s.mixed) commit("mix")}}>{l.swap} · {s.mixed?0:1}</Button>
      <Undo locale={locale} label={l.undo} available={canUndo} onUndo={undo}/>
      <Button variant="native" size="unstyled" aria-disabled={!active} onClick={()=>{if (active) change(start(level,best))}} title={restart} aria-label={restart}>↺</Button>
    </div>
    </div>
    {(map || s.end) && <div data-panel="" tabIndex={-1}>
      {map?<><strong>{choose}</strong><div data-map="">
        {Array.from({length:levels},(_,i)=><Button variant="native" size="unstyled" key={i} aria-current={i+1===level?"step":undefined} disabled={i>best.length}
          onClick={()=>i+1===level && !s.end?setPage("board"):change(start(i+1,best))}>{i+1}<small>{best[i]||"–"}</small></Button>)}
      </div><Button variant="native" size="unstyled" onClick={()=>setPage("board")}>{l.back}</Button></>:<>
        <svg viewBox="0 0 31 31" width="52" height="52"><Chest/></svg>
        <strong>{won?l.won:l.lost}</strong>
        <span>{total-s.chests.length}/{total} {l.chests} · {count(l.points, s.score)}</span>
        <span>{l.best} · {best[level-1] || "–"}</span>
        {won && <Button variant="native" size="unstyled" onClick={()=>level<levels?change(start(level+1,best)):setPage("map")}>
          {level<levels?l.next:choose} →</Button>}
        <Button variant="native" size="unstyled" onClick={()=>change(start(level,best))}>{restart}</Button>
      </>}
    </div>}
  </div>
}
