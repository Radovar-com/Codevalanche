"use client"

import { Textarea } from "@/components/ui/textarea"
import { Button } from "@/components/ui/button"
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react"
import { Icon } from "../Icon"
import type { ArcadeStorage } from "../storage.ts"
import { GameCover } from "../workshop/GameCover"
import type { PlayerProps } from "../workshop/Player"
import { dailyKey, openDaily, utcDay, type DailySnapshot } from "./model.ts"
import { dailyText, shareText } from "./text.ts"
import s from "./Daily.module.css"

export { dailyTitle } from "./text.ts"

const Player=lazy(()=>import("../workshop/Player"))
type DailyScope = { rootKey:string; storage?:ArcadeStorage; locale:string }
type DailyProps = DailyScope & { paused?:boolean; onSound?:PlayerProps["onSound"]; onFinish?:(score:number,won:boolean)=>void }

// A single UTC boundary, with a second check when the device wakes from sleep.
// Never trigger a challenge, a notification or a focus change from this timer.
export function useDay(paused=false) {
  const [day,setDay]=useState(()=>utcDay())
  useEffect(()=>{
    if(paused)return
    let timer:number
    function sync() {
      window.clearTimeout(timer)
      const now=Date.now()
      setDay(utcDay(now))
      timer=window.setTimeout(sync,86_400_000-now%86_400_000+25)
    }
    sync()
    window.addEventListener("focus",sync)
    document.addEventListener("visibilitychange",sync)
    return ()=>{
      window.clearTimeout(timer)
      window.removeEventListener("focus",sync)
      document.removeEventListener("visibilitychange",sync)
    }
  },[paused])
  return day
}

function DateStamp({day,lang}:{day:string;lang:string}) {
  const date=new Intl.DateTimeFormat(lang,{month:"short",day:"numeric",timeZone:"UTC",timeZoneName:"short"})
  return <time dateTime={day} title={date.format(new Date(day+"T00:00:00Z"))}>{date.format(new Date(day+"T00:00:00Z"))}</time>
}

export function DailyCard({rootKey,storage,locale,label,onOpen}:DailyScope & {label:string;onOpen:()=>void}) {
  const day=useDay()
  const [revision,refresh]=useState(0)
  useEffect(()=>{
    function changed(event:StorageEvent) {
      if (!event.key || event.key===dailyKey(rootKey)) refresh(v=>v+1)
    }
    window.addEventListener("storage",changed)
    return ()=>window.removeEventListener("storage",changed)
  },[rootKey])
  const state=useMemo(()=>openDaily(rootKey,storage,day).snapshot(),[day,storage,rootKey,revision])
  const t=dailyText(locale)
  const n=t.number
  return <div className={s.banner} lang={t.lang} dir={t.dir}>
    <Button variant="native" size="unstyled" className={s.card} type="button" onClick={onOpen} data-testid="arcade-daily" data-completed={state.count}>
      <span className={s.art} aria-hidden="true" dir="ltr">
        {state.games.map((game,i)=><span key={game.title} data-done={!!state.scores[i]}>
          <GameCover game={game}/>{!!state.scores[i]&&<i><Icon name="check"/></i>}
        </span>)}
      </span>
      <span className={s.lead}>
        <strong>{t.title}</strong>
        <span>{t.rounds.join(" · ")}</span>
      </span>
      <span className={s.tracker}>
        <b><Icon name="trophy"/><bdi>{n(state.count)}/{n(3)}</bdi></b>
        <span>{t.streak} <b>{n(state.streak)}</b></span>
      </span>
      <span className={s.cta}>{label}</span>
    </Button>
  </div>
}

function Result({state,locale,paused}:{state:DailySnapshot;locale:string;paused:boolean}) {
  const t=dailyText(locale)
  const [status,setStatus]=useState<"idle"|"copied"|"manual">("idle")
  const text=shareText(state,locale)
  const field=useRef<HTMLTextAreaElement>(null)
  useEffect(()=>{
    if (status==="manual"&&!paused) field.current?.select()
  },[status,paused])
  async function copy() {
    if (paused) return
    try {
      await navigator.clipboard.writeText(text)
      setStatus("copied")
    } catch { setStatus("manual") }
  }
  return <div className={s.result} data-testid="daily-result">
    <strong role="status"><Icon name="trophy"/>{t.score} {t.number(state.total)}</strong>
    <Button variant="native" size="unstyled" className={s.action} type="button" disabled={paused} onClick={copy} data-testid="daily-share">
      {status==="copied"?<Icon name="check"/>:<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <rect x="8" y="8" width="13" height="13" rx="3"/><path d="M5 16H4q-1 0-1-2V5q0-2 2-2h10q1 0 1 2"/>
      </svg>}
      <span aria-live="polite">{status==="copied"?t.copied:t.copy}</span>
    </Button>
    {status==="manual"&&<label>{t.manual}<Textarea variant="bare" ref={field} readOnly rows={5} value={text} onFocus={e=>e.currentTarget.select()}/></label>}
  </div>
}

function Rounds({day,rootKey,storage,locale,paused=false,onSound,onFinish}:DailyProps & {day:string}) {
  const [session]=useState(()=>openDaily(rootKey,storage,day))
  const [state,setState]=useState(()=>session.snapshot())
  const [error,setError]=useState("")
  const wrap=useRef<HTMLDivElement>(null)
  const changed=useRef(false)
  const {active,games,scores,count,streak}=state
  const t=useMemo(()=>dailyText(locale),[locale])
  const next=[(active+1)%3,(active+2)%3].find(i=>!scores[i])
  useEffect(()=>{
    if (changed.current && !paused) {
      changed.current=false
      wrap.current?.querySelector<HTMLElement>('[data-testid="workshop-player"]')?.focus({preventScroll:true})
    }
  },[active,paused])
  function select(index:number) {
    if (paused || index===active || day!==utcDay()) return
    changed.current=true
    setError("")
    setState(session.select(index))
  }
  return <div className={s.session} data-testid="daily-session" data-day={day} data-completed={count}
    data-streak={streak} data-score={state.total} lang={t.lang} dir={t.dir}>
    <div className={s.strip}>
      <DateStamp day={day} lang={t.lang}/>
      <bdi>{t.number(count)}/{t.number(3)}</bdi>
      <span>{t.streak} <b>{t.number(streak)}</b></span>
    </div>
    <div className={s.rounds} role="group" aria-label={t.title}>
      {games.map((game,i)=><Button variant="native" size="unstyled" type="button" key={game.title} disabled={paused}
        aria-pressed={i===active} data-done={!!scores[i]} data-testid={"daily-round-"+i}
        aria-label={[game.title,t.rounds[i],scores[i]?t.won+" "+t.number(scores[i]):""].join(" ").trim()}
        onClick={()=>select(i)}>
        <span aria-hidden="true">{scores[i]?<Icon name="check"/>:t.number(i+1)}</span>
        <bdi>{game.title}</bdi>
      </Button>)}
    </div>
    {count===3 ? <Result key={locale+state.total} state={state} locale={locale} paused={paused}/> :
      state.activeStatus==="won" && next!==undefined && <Button variant="native" size="unstyled" className={s.action} disabled={paused} type="button"
        data-testid="daily-next" onClick={()=>select(next)}>{t.next} · {games[next].title}<Icon name="play"/></Button>}
    {state.temporary&&<small role="status">{t.temporary}</small>}
    {error&&<small role="alert">{error}</small>}
    <div ref={wrap}>
      <Suspense fallback={null}><Player embedded onSound={onSound} key={active} game={games[active]} locale={locale} paused={paused} resume={state.resume[active]}
        onSave={raw=>{ if (!paused && day===utcDay()) setState(session.commit(active,raw)) }}
        onFinish={(score,won)=>{if (!paused && day===utcDay()) onFinish?.(score,won)}}
        onError={setError}/></Suspense>
    </div>
  </div>
}

export default function Daily(props:DailyProps) {
  const day=useDay(props.paused)
  return <Rounds key={props.rootKey+"."+day} {...props} day={day}/>
}
