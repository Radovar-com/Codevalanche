import { Button } from "@/components/ui/button"
import "../art-palette.css"
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react"
import type { BloomCopy } from "./copy.ts"
import { Spirit, Firefly } from "./Art"
import { SIZE, type GameState, type BloomAction, type BloomWave } from "./contract.ts"
import s from "./Bloomfall.module.css"

export type BloomFrame = {
  stage: "swap" | "burst" | "fall" | "wrong"
  wave?: BloomWave
  action: BloomAction
  depth: number
  points?: number
}
type BloomGrid = {
  prefix: string; state: GameState; frame?: BloomFrame; suggestion: BloomAction | null
  blocked: boolean; armed: boolean; copy: BloomCopy; number: (n:number)=>string; selected: number | null
  onPress: (at: number) => void; onSwap: (a: number,b: number) => void
}
function displacement(f: BloomFrame | undefined, i: number): { x: number; y: number } | null {
  if (!f) return null
  let x=0,y=0
  if (f.stage === "fall" && f.wave) {
    const source = f.wave.board.indexOf(f.wave.after.board[i])
    y = source < 0 ? -1 - Math.floor(i/SIZE) : Math.floor((source-i)/SIZE)
    y = Math.max(y,-4)
  }
  if ((f.stage==="swap" || f.stage==="wrong") && f.action.type==="swap") {
    const {a,b} = f.action, from=i===b?a:i===a?b:i
    x = from%SIZE-i%SIZE
    y = Math.floor(from/SIZE)-Math.floor(i/SIZE)
  }
  return x || y ? { x, y } : null
}
function neighbor(i:number,j:number) {
  return Math.abs(Math.floor(i/SIZE)-Math.floor(j/SIZE))+Math.abs(i%SIZE-j%SIZE)===1
}
export function Board({prefix,state,frame,suggestion,blocked,armed,selected,copy,number,onPress,onSwap}:BloomGrid) {
  const names=[copy.flame,copy.leaf,copy.drop,copy.star,copy.cat]
  const box=useRef<HTMLDivElement>(null)
  const drag=useRef<{i:number;x:number;y:number;id:number}|null>(null)
  const [cursor,setCursor]=useState(0)
  useLayoutEffect(()=>{if(blocked)drag.current=null},[blocked])
  function start(e: PointerEvent<HTMLButtonElement>,i:number) {
    if (blocked || !e.isPrimary || e.button!==0) return
    e.preventDefault()
    drag.current={i,x:e.clientX,y:e.clientY,id:e.pointerId}
    e.currentTarget.setPointerCapture(e.pointerId)
    setCursor(i)
  }
  function end(e:PointerEvent<HTMLButtonElement>) {
    const d=drag.current
    if(!d||d.id!==e.pointerId) return
    drag.current=null
    if(blocked) return
    const dx=e.clientX-d.x,dy=e.clientY-d.y
    if(Math.max(Math.abs(dx),Math.abs(dy)) < e.currentTarget.clientWidth*.26) {onPress(d.i);return}
    const other=d.i+(Math.abs(dx)>Math.abs(dy)?Math.sign(dx):SIZE*Math.sign(dy))
    if(other>=0&&other<49&&neighbor(d.i,other)) onSwap(d.i,other)
  }
  function key(e:KeyboardEvent<HTMLButtonElement>,i:number) {
    const dir=({ArrowUp:-7,ArrowDown:7,ArrowLeft:-1,ArrowRight:1} as Record<string,number>)[e.key]
    if(!dir||e.ctrlKey||e.altKey||e.metaKey)return
    e.preventDefault()
    e.stopPropagation()
    const to=i+dir
    if(!neighbor(i,to)||to<0||to>48||blocked)return
    setCursor(to)
    box.current?.querySelector<HTMLButtonElement>('[data-cell="'+to+'"]')?.focus({preventScroll:true})
    if(e.shiftKey) onSwap(i,to)
  }
  return <div ref={box} className={s.grid} role="group" dir="ltr" aria-label={copy.board} data-testid="bloom-board" data-armed={armed}>
    {state.board.map((piece,i)=>{
      const fly=state.flies.includes(i),ice=state.ice.includes(i)
      const guide = suggestion?.type==="swap"&&(i===suggestion.a||i===suggestion.b)
      const burst=frame?.stage==="burst"&&frame.wave?.cleared.includes(i)
      const effect=frame?.stage==="wrong"&&frame.action.type==="swap"&&[frame.action.a,frame.action.b].includes(i)
      const label=[number(Math.floor(i/7)+1)+", "+number(i%7+1), names[piece.color], piece.special!=="none" && copy[piece.special],fly&&copy.fly,ice&&copy.ice].filter(Boolean).join(" · ")
      const shift=displacement(frame,i)
      return <Button variant="native" size="unstyled" type="button" className={s.cell} key={i} data-cell={i} tabIndex={i===cursor?0:-1}
        aria-label={label} aria-pressed={i===selected} aria-disabled={blocked}
        data-fly={fly} data-ice={ice} data-guide={guide||false} data-effect={effect||false}
        onFocus={()=>setCursor(i)}
        onPointerDown={e=>start(e,i)} onPointerUp={end} onPointerCancel={()=>{drag.current=null}}
        onLostPointerCapture={()=>{drag.current=null}} onKeyDown={e=>key(e,i)}
        onClick={e=>{if(!blocked && !e.detail)onPress(i)}}>
        <span className={s.piece} data-shift-x={shift?.x} data-shift-y={shift?.y} data-motion={burst?"burst":shift?frame?.stage:""}>
          <Spirit prefix={prefix} {...piece}/>
        </span>
        {ice&&<svg aria-hidden className={s.frost} viewBox="0 0 56 56"><path fill="var(--arc-art-sky-48)" stroke="var(--arc-art-teal-46)" strokeWidth="2" d="M4 20L3 7L13 3H47L53 11L52 38L46 52H12L4 44Z"/><path stroke="var(--arc-art-teal-39)" fill="none" strokeWidth="2" d="M3 9L12 17L9 28L19 33M13 18L25 16M50 46L40 38L43 25L33 23M40 38L30 44"/></svg>}
        {fly&&<span className={s.fly} data-free={burst||false}><Firefly prefix={prefix}/></span>}
        {burst&&<span aria-hidden className={s.flash}/>}
        {guide&&suggestion?.type==="swap"&&i===suggestion.a&&<span aria-hidden data-dir={suggestion.b-suggestion.a} className={s.swapIcon}>⇄</span>}
      </Button>
    })}
    {frame?.stage==="burst"&&frame.points!=null&&<span className={s.points} key={frame.depth} aria-hidden>{frame.depth>1?"×"+number(Math.min(frame.depth,5))+"  ":""}+{number(frame.points)}</span>}
  </div>
}
