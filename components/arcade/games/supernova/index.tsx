"use client"

import { Button } from "@/components/ui/button"
import type { Keeping } from "../../saves.ts"
import "../../art-palette.css"
import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react"
import type { ArcadeStage } from "../../api.ts"
import { gameCopy, gameLocale } from "../../gameLocale.ts"
import { strings } from "./copy.ts"
import { Nebula, StarGem } from "./art.tsx"
import { aim, clamp, fresh, hint, levels, origin, position, range, replay, shoot, sky, trace, type NovaLog } from "./engine.ts"
import { openMission } from "./mission.ts"
import styles from "./nova.module.css"

export default function Supernova(props:ArcadeStage) {
  return <Mission key={props.storageKey} {...props}/>
}
function Mission({locale,storageKey,saves,paused,sound,onResult,onMood,companion}:ArcadeStage) {
  const l = gameCopy(locale, strings)
  const language = gameLocale(locale)
  const count = (template: string, value: number) => template.replace("{n}", String(value))
  const [mission]=useState(()=>openMission(storageKey,saves))
  const [log,setLog]=useState(mission.initial)
  const {level,angles,angle,flying,best}=log
  const s=useMemo(()=>replay(level,angles)!,[level,angles])
  const field=useMemo(()=>sky(level),[level])
  const path=useMemo(()=>trace(field,angle),[field,angle])
  const [page,setPage]=useState<"board"|"map">("board")
  const map=page==="map"
  const gameRoot=useRef<HTMLDivElement>(null)
  const ownsFocus=useRef(false)
  // When the board becomes inert, keep keyboard control in the new view.
  // Compact mode can deliberately leave focus in the host's draft.
  useLayoutEffect(()=>{
    const root=gameRoot.current
    if (paused) { ownsFocus.current=false; return }
    if (!root || !ownsFocus.current) return
    const doc=root.ownerDocument
    if (doc.activeElement!==doc.body && !root.contains(doc.activeElement)) return
    root.querySelector<HTMLElement | SVGSVGElement>(map || s.end ? "[data-panel]" : "[role=application]")?.focus({preventScroll:true})
  },[map,s.end,paused])
  const [hitCount,setHitCount]=useState(0)
  const comet=useRef<SVGGElement>(null)
  const trail=useRef<SVGGElement>(null)
  const bursts=useRef(new Map<number,SVGGElement>())
  const [message,setMessage]=useState<"tip"|"retry"|"aim"|null>(null)
  const [keeping,setKeeping]=useState<Keeping>("kept")
  const elapsed=useRef(0)
  const done=useRef(()=>{})
  const pressed=useRef<number|null>(null)
  const active=!paused && !map && !s.end && !flying
  const impacts=useMemo(()=>path.hits.filter(h=>s.hp[h.id]),[path,s])
  const score=s.score+50*hitCount*(hitCount+1)
  useLayoutEffect(()=>{
    if (!mission.retry(saves)) setKeeping("session")
  },[mission,saves])
  function save(next:NovaLog,terminal=false) {
    setLog(next)
    setKeeping(mission.write(saves,next,terminal)?"kept":"session")
  }
  function change(next:NovaLog) {
    if (paused || flying) return
    setMessage(null)
    setPage("board")
    save(next)
  }
  function adjust(value:number,tip=false) {
    if (!active) return
    setMessage(tip?"tip":"aim")
    save({...log,angle:clamp(value)})
  }
  function suggest() {
    if (!active) return
    onMood?.("thinking")
    const a=hint(s)
    if (a===null) setMessage("retry")
    else adjust(a,true)
  }
  function launch() {
    if (!active) return
    pressed.current=null
    setMessage(null)
    save({...log,flying:true})
    sound("pop")
  }

  // Persist the launch before animating. Reopening an unfinished flight
  // replays the same path. A settled flight is never submitted on mount.
  useLayoutEffect(()=>{
    done.current=()=>{
      if (!flying || paused) return
      const next=shoot(s,angle)!
      const records=best.slice()
      if (next.end==="won") records[level-1]=Math.max(next.score,best[level-1]||0)
      save({...log,best:records,angles:[...angles,angle],flying:false},!!next.end)
      elapsed.current=0
      setHitCount(0)
      if (next.end) onResult({level,score:next.score,won:next.end==="won",mode:"campaign"})
      if (next.combo) sound(next.end==="won"?"win":"spark")
    }
  })
  useLayoutEffect(()=>{
    if (paused) pressed.current=null
    if (paused || !flying) return
    const reduced=window.matchMedia("(prefers-reduced-motion: reduce)")
    const tail=Array.from(trail.current?.children ?? [])
    const flashes=impacts.map(({distance},i)=>({distance,node:bursts.current.get(i)}))
    let hits=impacts.filter(h=>h.distance<=elapsed.current*.46).length
    let last=performance.now(), frame=0
    function step(now:number) {
      elapsed.current+=Math.max(0,now-last)
      last=now
      const d=elapsed.current*.46
      if (reduced.matches || d>=range) { done.current(); return }
      const point=position(path,d)
      comet.current?.setAttribute("transform",`translate(${point.x} ${point.y})`)
      for (let i=0;i<tail.length;i++) {
        const pt=position(path,d-(tail.length-i)*3.9)
        tail[i].setAttribute("cx",String(pt.x))
        tail[i].setAttribute("cy",String(pt.y))
      }
      // Only a new impact changes React's score, shield and live message.
      const before=hits
      while (hits<impacts.length && impacts[hits].distance<=d) hits++
      if (hits!==before) setHitCount(hits)
      for (let i=0;i<hits;i++) {
        const {distance,node}=flashes[i]
        if (!node) continue
        const age=d-distance
        if (age>=146) {
          node.setAttribute("opacity","0")
          flashes[i].node=undefined
          continue
        }
        node.setAttribute("opacity",String(1-age/146))
        node.children[0].setAttribute("r",String(10+age*.16))
        node.children[1].setAttribute("y",String(-age*.12))
      }
      frame=requestAnimationFrame(step)
    }
    frame=requestAnimationFrame(step)
    return ()=>cancelAnimationFrame(frame)
  },[paused,flying,path,impacts])
  function target(e:PointerEvent<SVGSVGElement>) {
    if (!active || pressed.current!==e.pointerId) return
    const box=e.currentTarget.getBoundingClientRect()
    const value=aim((e.clientX-box.left)*320/box.width,(e.clientY-box.top)*258/box.height)
    if (value!==angle) adjust(value)
  }
  function key(e:KeyboardEvent<SVGSVGElement>) {
    if (!active || e.altKey || e.ctrlKey || e.metaKey) return
    switch(e.key.toLowerCase()) {
      case "arrowleft": adjust(angle-(e.shiftKey?5:1)); break
      case "arrowright": adjust(angle+(e.shiftKey?5:1)); break
      case "h": suggest(); break
      case "enter": case " ": if (!e.repeat) launch(); break
      default: return
    }
    e.stopPropagation()
    e.preventDefault()
  }
  const clue=l.clue
  const restart=l.restart
  const remaining = s.left - Number(flying)
  const choose=l.choose
  const goal=l.goal
  const info=keeping==="session"?l.offline:
    flying?(hitCount?`${count(l.combo, hitCount)}   +${100*hitCount}`:l.flight):
    message==="retry"?l.retry:
    message==="tip"?l.tip:
    message==="aim"?l.aim:
    s.hp.includes(2)?l.shield:
    field.planets.length?l.planets:goal
  const won=s.end==="won"
  return <div className={styles.nova} inert={paused} ref={gameRoot} lang={language} dir="ltr"
    onFocusCapture={()=>{ownsFocus.current=true}}
    onBlurCapture={e=>{if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) ownsFocus.current=false}}>
    <div inert={map || !!s.end}>
    <div data-hud="">
      <Button variant="native" size="unstyled" aria-disabled={!active} title={choose} aria-label={choose} onClick={()=>{if (active) setPage("map")}}>{count(l.sector, level)} ⌄</Button>
      <b aria-label={l.score}>✦ {score}</b>
      <span>★ {s.hp.filter(v=>!v).length+impacts.slice(0,hitCount).filter(h=>s.hp[h.id]===1).length}/{s.hp.length}</span>
    </div>
    <svg data-field="" viewBox="0 0 320 258" role="application" tabIndex={map||s.end?-1:0}
      aria-label={goal+" "+l.keys}
      onKeyDown={key} onPointerDown={e=>{
        if (!active || !e.isPrimary || e.button!==0) return
        pressed.current=e.pointerId
        e.currentTarget.setPointerCapture(e.pointerId)
        target(e)
      }}
      onPointerMove={target} onPointerUp={e=>{target(e);pressed.current=null}}
      onLostPointerCapture={()=>{pressed.current=null}} onPointerCancel={()=>{pressed.current=null}}>
      <Nebula planets={field.planets}/>
      {!flying && path.vertices.slice(1).map((v,i)=>{
        const a=path.vertices[i]
        return <g key={i} opacity={Math.max(.39,1-i*.17)}>
          <line x1={a.x} y1={a.y} x2={v.x} y2={v.y} stroke="var(--arc-art-teal-43)" strokeWidth="3.3" strokeDasharray=".1 8" strokeLinecap="round"/>
          <circle cx={v.x} cy={v.y} r="3" fill="var(--arc-art-teal-30)" stroke="white"/>
        </g>
      })}
      {field.stars.map(({x,y},i)=>{
        const j=impacts.findIndex(h=>h.id===i)
        const hit=j>=0 && j<hitCount
        return <g key={i} transform={`translate(${x} ${y})`}>
          <StarGem hp={s.hp[i]-Number(hit)} lit={!flying && j>=0}/>
          {flying && j>=0 && <g opacity="0" aria-hidden="true" ref={node=>{
            if (node) bursts.current.set(j,node)
            else bursts.current.delete(j)
          }}>
            <circle r="10" fill="none" stroke="var(--arc-art-yellow-27)" strokeDasharray="2 4" strokeWidth="3"/>
            <text textAnchor="middle" fill="var(--arc-art-yellow-83)" stroke="var(--arc-art-magenta-18)" strokeWidth="3" paintOrder="stroke" fontSize="13" fontWeight="800">+{100*(j+1)}</text>
          </g>}
        </g>
      })}
      <g transform={`translate(${origin.x} ${origin.y})`}>
        <path d="M-31 13L-18 2L0 6L18 2L31 13L12 18H-12Z" fill="var(--arc-art-indigo-9)" stroke="var(--arc-art-indigo-44)" strokeWidth="2"/>
        <path d="M-20 8L-11 13H11L20 8" stroke="var(--arc-art-teal-24)" strokeWidth="3" fill="none"/>
        <g transform={`rotate(${angle})`}>
          <path d="M-11 -7L-15 -18L-18 -9L-14 3L-7 8H7L14 3L18 -9L15 -18L11 -7Z" fill="var(--arc-art-indigo-40)" stroke="var(--arc-art-indigo-46)" strokeWidth="1.5"/>
          <path d="M-9 -6L-14 -14L-12 0L-6 6H6L12 0L14 -14L9 -6Z" fill="var(--arc-art-indigo-14)"/>
        </g>
      </g>
      {flying && <g ref={trail}>{Array.from({length:15},(_,i)=>
        <circle key={i} cx={origin.x} cy={origin.y} r={i*.45+.7} opacity={(i+1)/17} fill="var(--arc-art-teal-29)"/>
      )}</g>}
      <g key={flying?"flight":"rest"} ref={comet} data-comet="" transform={`translate(${origin.x} ${origin.y})`}>
        <circle r="8" fill="var(--arc-art-teal-21)" stroke="var(--arc-art-teal-45)" strokeWidth="1.5"/>
        <circle cx="-1" cy="-1" r="5.2" fill="white"/>
      </g>
    </svg>
    <div data-stats="">
      <span>{count(remaining === 1 ? l.shot : l.shots, remaining)}</span>
      <b>{angle>0?"+":""}{angle}°</b>
      <span>{flying?"×"+hitCount:count(l.path, impacts.length)}</span>
    </div>
    <Button variant="native" size="unstyled" data-guide="" aria-disabled={!active} onClick={suggest} aria-label={companion.name+" · "+clue} title={companion.name+" · "+clue}>
      <span data-avatar="">{companion.avatar}</span><span aria-live="polite" dir="auto">{info}</span><b>{clue}</b>
    </Button>
    <div data-actions="">
      <Button variant="native" size="unstyled" aria-disabled={!active || angle<=-72} onClick={()=>{if (angle>-72) adjust(angle-1)}} aria-label={l.left}>−</Button>
      <Button variant="native" size="unstyled" aria-disabled={!active || angle>=72} onClick={()=>{if (angle<72) adjust(angle+1)}} aria-label={l.right}>+</Button>
      <Button variant="native" size="unstyled" aria-disabled={!active} onClick={launch}>{l.launch} ↑</Button>
      <Button variant="native" size="unstyled" aria-disabled={!active} onClick={()=>{if (active) change(fresh(level,best))}} title={restart} aria-label={restart}>↺</Button>
    </div>
    </div>
    {(map || s.end) && <div data-panel="" tabIndex={-1}>
      {map?<><strong>{choose}</strong><div data-map="">
        {Array.from({length:levels},(_,i)=><Button variant="native" size="unstyled" key={i} aria-current={i+1===level?"step":undefined} disabled={i>best.length}
          onClick={()=>i+1===level && !s.end?setPage("board"):change(fresh(i+1,best))}>{i+1}<small>{best[i]||"–"}</small></Button>)}
      </div><Button variant="native" size="unstyled" onClick={()=>setPage("board")}>{l.back}</Button></>:<>
        <svg viewBox="-20 -20 40 40" width="70" height="70"><StarGem hp={1} lit={won}/></svg>
        <strong>{won?l.won:l.lost}</strong>
        <span>{s.hp.filter(v=>!v).length}/{s.hp.length} ★ · {count(l.points, score)}</span>
        <span>{l.best} · {best[level-1]||"–"}</span>
        {won && <Button variant="native" size="unstyled" onClick={()=>level<levels?change(fresh(level+1,best)):setPage("map")}>
          {level<levels?l.next:choose} →</Button>}
        <Button variant="native" size="unstyled" onClick={()=>change(fresh(level,best))}>{restart}</Button>
      </>}
    </div>}
  </div>
}
