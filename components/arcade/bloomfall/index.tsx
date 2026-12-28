"use client"

import { Button } from "@/components/ui/button"
import { NINJA_NAME } from "../../../lib/localization/arcade/names.ts"
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { ArcadeStage } from "../api.ts"
import type { BloomAction, GameState } from "./contract.ts"
import { CHARGE } from "./contract.ts"
import { hint, play, status } from "./engine.ts"
import { levels, starsFor } from "./campaign.ts"
import { advance, frontier, lookup, openBook, openRound, resume, today, totalStars, type BloomProgress } from "./progress.ts"
import { BloomArtDefs, Firefly, Ninja, Spirit } from "./Art"
import { Board, type BloomFrame } from "./Board"
import { Forest } from "./Forest"
import s from "./Bloomfall.module.css"

import { gameLocale, textDirection } from "../gameLocale.ts"
import { bloomCopy } from "./copy.ts"
import { levelNames } from "./titles.ts"

const zoneFor = (id:number) => Math.floor((Math.max(1,id)-1)/8)
type BloomPage = "play"|"map"|"help"|"restart"
type Scene = { frame: BloomFrame; state: GameState }
function Stars({n,number}:{n:number;number:(n:number)=>string}) {
  return <span className={s.stars} aria-label={number(n)+"/"+number(3)}>{[1,2,3].map(i=><span key={i} data-lit={i<=n}>★</span>)}</span>
}
function Tool({kind}:{kind:"hint"|"restart"|"help"|"map"}) {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" aria-hidden>
    <path d={{hint:"M9 18h6m-5 3h4M8 15c0-2-3-3-3-7a7 7 0 1 1 14 0c0 4-3 5-3 7ZM10 8l2 2 2-2m-2 2v5",restart:"M4 10a8 8 0 1 1 1 7M4 4v6h6",help:"M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0M9 9a3 3 0 1 1 4 3c-1 .4-1 1-1 2m0 3v.1",map:"M3 6l6-3 6 3 6-3v15l-6 3-6-3-6 3zm6-3v15m6-12v15"}[kind]}/>
  </svg>
}

export default function Bloomfall(props:ArcadeStage) {
  return <Garden key={props.storageKey} {...props}/>
}
function Garden({storageKey,saves,paused,companion,sound,onResult,onMood,locale}:ArcadeStage) {
  const language=gameLocale(locale)
  const l=bloomCopy(language)
  const names=useMemo(()=>levelNames(language),[language])
  const zones=[l.zone1,l.zone2,l.zone3,l.zone4,l.zone5]
  const number=useMemo(()=>new Intl.NumberFormat(language,{useGrouping:false}).format,[language])
  const prefix="bf"+useId().replace(/[^a-zA-Z0-9_-]/g,"")
  const [book]=useState(()=>openBook(storageKey,{getItem:saves.read,setItem:(_,raw)=>saves.write(raw)}))
  const [original]=useState(()=>book.read())
  const [issue,setIssue]=useState(original.issue)
  const [p,setP]=useState(original.p)
  const [result,setResult]=useState(original.state)
  const [scene,setScene]=useState<Scene>()
  const [page,setPage]=useState<BloomPage>("play")
  const [selected,select]=useState<number|null>(null)
  const [tool,setTool]=useState<"swap"|"power">("swap")
  const armed=tool==="power"
  const [prompt,setPrompt]=useState<BloomAction|null>(null)
  const [notice,setNotice]=useState<""|"swap"|"miss"|"shuffle"|"charge">("")
  const [pageZone,setZone]=useState(0)
  const timer=useRef<ReturnType<typeof setTimeout>|null>(null)
  const running=useRef(false)
  const soundRef=useRef(sound)
  useEffect(()=>{soundRef.current=sound},[sound])
  const stage=scene?.state??result
  const level=useMemo(()=>lookup(p.current),[p.current])
  const zone=zoneFor(level.id), showZone=page==="map"?pageZone:zone
  const id=level.id
  const outcome=status(result), finished=outcome!=="playing"&&!scene
  const blocked=paused||!!scene||finished||page!=="play"
  const ready=stage.energy>=CHARGE
  const unlocked=frontier(p)
  const guided = id===1 && result.turn===0 && p.settings.assist
  const first=useMemo(()=>guided?hint(level,result):null,[guided,level,result])
  const levelName=id?names.campaign[id-1]:names.daily(p.current)
  const roundName=id?l.level.replace("{n}",number(id)):l.daily+" · "+p.current.slice(5).replace(/\d/g,d=>number(+d))
  const pet=companion.avatar||<Ninja prefix={prefix} charged={ready}/>
  const petName=companion.name||NINJA_NAME
  const records=p.slots[p.current]
  const todayKey=today()
  function resetEffects() {
    if(timer.current!==null)clearTimeout(timer.current)
    timer.current=null;running.current=false
  }
  useLayoutEffect(()=>()=>resetEffects(),[])
  useLayoutEffect(()=>{
    if(!paused)return
    // The turn is already saved. Skip its remaining frames, but keep a pending choice.
    resetEffects();setScene(undefined)
  },[paused])
  function save(next:BloomProgress) {
    setP(next)
    if(issue!=="damaged"&&issue!=="changed")setIssue(book.write(next))
  }
  function change(key:string,restart=false) {
    if(paused)return
    const next=openRound(p,key,restart)
    let game:GameState
    try {game=resume(next)} catch {setIssue("damaged");return}
    resetEffects();setResult(game);setScene(undefined);save(next)
    setPage("play");select(null);setTool("swap");setPrompt(null);setNotice("")
  }
  function open(next:BloomPage) {
    if(paused)return
    resetEffects();setScene(undefined);select(null);setTool("swap");setNotice("");setPage(next)
    if(next==="map")setZone(zoneFor(id||unlocked))
  }
  function suggest() {
    if(blocked||running.current)return
    onMood?.("thinking")
    select(null);setTool("swap");setNotice("swap");setPrompt(hint(level,result))
  }
  function act(action: BloomAction) {
    if(running.current||paused||finished||page!=="play")return
    const turn=play(level,result,action)
    select(null);setNotice("");setPrompt(null);setTool("swap")
    if(!turn) {
      setNotice("miss")
      running.current=true
      setScene({state:result,frame:{stage:"wrong",action,depth:0}})
      timer.current=setTimeout(()=>{setScene(undefined);running.current=false},230)
      return
    }
    // Commit before animating. Losing focus, minimizing or unmounting must not lose a move.
    const committed=advance(p,action,turn.state,level)
    save(committed);setResult(turn.state)
    const end=status(turn.state)
    if(end!=="playing"){
      onResult({level:id,score:turn.state.score,won:end==="won",mode:id?"campaign":"daily",
        challenge:id?undefined:p.current,replay:JSON.stringify(committed.slots[p.current].path)})
    }
    function done(){
      running.current=false;setScene(undefined)
      if(turn?.shuffled)setNotice("shuffle")
      if(end==="won")soundRef.current("win")
    }
    if(window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      if(end!=="won"){
        soundRef.current(turn.waves.length>1?"spark":"pop")
        if(turn.waves.length>1)onMood?.("happy")
      }
      done();return
    }
    running.current=true
    const steps:{scene:Scene;ms:number;cue?:"pop"|"spark"}[]=[]
    let before=result
    for(const [j,w] of turn.waves.entries()){
      const depth=j+1, ms=j<3?182:100
      const swapped={...before, board:w.board, moves:w.after.moves}
      if(!j) steps.push({scene:{state:swapped,frame:{stage:"swap",depth,action}},ms:125})
      steps.push({scene:{state:swapped,frame:{stage:"burst",depth,action,wave:w,points:w.after.score-before.score}},ms,
        cue:j===0&&action.type==="swap"?"pop":j<4?"spark":undefined})
      steps.push({scene:{state:w.after,frame:{stage:"fall",depth,action,wave:w}},ms})
      before=w.after
    }
    function animate(index:number) {
      const current=steps[index]
      if(!current){done();return}
      if(current.cue)soundRef.current(current.cue)
      setScene(current.scene);timer.current=setTimeout(()=>animate(index+1),current.ms)
    }
    animate(0)
  }
  function press(i:number) {
    if(armed){act({type:"power",at:i});return}
    if(selected===i){select(null);return}
    if(selected!==null&&Math.abs(selected%7-i%7)+Math.abs(Math.floor(selected/7)-Math.floor(i/7))===1){
      act({type:"swap",a:selected,b:i});return
    }
    setNotice("");select(i)
  }
  const msg=armed?l.choose:
    (notice && l[notice])||(ready?l.ready:
    guided?l.start:
    stage.ice.length?l.iceHint:
    stage.flies.length?l.goldHint:
      l.collect)
  const goalLabel=l.goal
  const goBack=<Button variant="native" size="unstyled" type="button" className={s.alt} onClick={()=>open("play")}>{l.back}</Button>
  return <div className={s.root} lang={language} dir={textDirection(language)} data-testid="bloomfall" data-zone={showZone} data-paused={paused}>
    <BloomArtDefs prefix={prefix}/>
    <div className={s.forest}><Forest zone={showZone} prefix={prefix}/></div>
    <div className={s.bar}>
      <Button variant="native" size="unstyled" type="button" onClick={()=>open(page==="map"?"play":"map")} aria-label={l.map} data-testid="bloom-map">
        <Tool kind="map"/>{page==="map"?number(totalStars(p))+" ★":roundName}<i>⌄</i>
      </Button>
      <span className={s.name} title={page==="play"?levelName:undefined}>{page==="play"?levelName:""}</span>
      <Button variant="native" size="unstyled" type="button" aria-label={l.help} onClick={()=>open(page==="help"?"play":"help")}><Tool kind="help"/></Button>
      <Button variant="native" size="unstyled" type="button" aria-label={l.restart} onClick={()=>open("restart")}><Tool kind="restart"/></Button>
    </div>
    <div className={s.hud}>
      <div><b data-testid="bloom-moves">{number(stage.moves)}</b><small>{l.moves}</small></div>
      <div className={s.goals}><div>
        {!!level.flies.length&&<span><Firefly prefix={prefix}/>{stage.flies.length?number(stage.flies.length):"✓"}</span>}
        {!!level.ice.length&&<span><i>❄</i>{stage.ice.length?number(stage.ice.length):"✓"}</span>}
        {level.collect&&<span><Spirit prefix={prefix} color={level.collect.color} special="none"/>{stage.left?number(stage.left):"✓"}</span>}
      </div><small>{goalLabel}</small></div>
      <div><b data-testid="bloom-score">{stage.score.toLocaleString(language)}</b><small>{l.score}</small></div>
    </div>
    <Board prefix={prefix} state={stage} frame={scene?.frame} blocked={blocked} copy={l} number={number}
      selected={selected} armed={armed} suggestion={selected===null&&!scene&&!armed?(prompt||first):null} onPress={press}
      onSwap={(a,b)=>armed?act({type:"power",at:a}):act({type:"swap",a,b})}/>
    <div className={s.bottom}>
      <Button variant="native" size="unstyled" type="button" className={s.pet} data-ready={ready} aria-label={petName+" · "+number(stage.energy)+"/"+number(CHARGE)}
        aria-pressed={armed} aria-disabled={blocked} data-testid="bloom-power" onClick={()=>{
          if(blocked||running.current)return
          if(!ready){setNotice("charge");return}
          setTool(armed?"swap":"power");select(null);setNotice("");setPrompt(null)
        }}>{pet}</Button>
      <div className={s.line}>
        <div className={s.labels}><strong>{petName}</strong><span>{number(stage.energy)}/{number(CHARGE)}</span></div>
        <progress className={s.meter} max={CHARGE} value={stage.energy} aria-hidden="true"/>
        <div role="status">{msg}</div>
      </div>
      <Button variant="native" size="unstyled" className={s.hint} type="button" data-testid="bloom-hint" aria-label={l.hint} onClick={suggest} aria-disabled={blocked}><Tool kind="hint"/></Button>
    </div>
    {(page!=="play"||finished)&&<div className={s.overlay} role="group" data-testid="bloom-sheet">
      {page==="map"?<>
        <div className={s.pages}><Button variant="native" size="unstyled" type="button" aria-disabled={paused||!pageZone} onClick={()=>{if(!paused&&pageZone>0)setZone(pageZone-1)}} aria-label={l.prev}>‹</Button>
          <div><small>{l.area.replace("{n}",number(pageZone+1)+"/"+number(5))}</small><h3>{zones[pageZone]}</h3></div>
          <Button variant="native" size="unstyled" type="button" aria-disabled={paused||pageZone===4} onClick={()=>{if(!paused&&pageZone<4)setZone(pageZone+1)}} aria-label={l.next}>›</Button></div>
        <div className={s.levels}>{levels.slice(pageZone*8,pageZone*8+8).map(l=><Button variant="native" size="unstyled" type="button" key={l.id} data-level={l.id} disabled={l.id>unlocked}
          aria-current={l.id===id} title={names.campaign[l.id-1]} onClick={()=>change(String(l.id),!!p.slots[String(l.id)]?.stars&&l.id!==id)}>
          <b>{number(l.id)}</b><Stars number={number} n={p.slots[String(l.id)]?.stars||0}/></Button>)}</div>
        <Button variant="native" size="unstyled" type="button" className={s.primary} data-testid="bloom-daily" onClick={()=>change(todayKey)}>✦ {l.challenge} {p.slots[todayKey]?.stars?"✓":""}</Button>
        {!id&&<Button variant="native" size="unstyled" type="button" className={s.alt} onClick={()=>change(String(unlocked))}>{l.continue}</Button>}
        {goBack}
      </>:page==="help"?<>
        <h3>{l.help}</h3>
        <p>{l.basics}</p>
        <p>{l.objectives}</p>
        {(["row","nova","prism"] as const).map((sp,j)=><div className={s.help} key={sp}><Spirit prefix={prefix} color={j} special={sp}/><span>{[
          l.four,
          l.blast,
          l.five,
        ][j]}</span></div>)}
        <p>{l.power}</p>
        <p>★★★ · {l.par.replace("{n}",number(level.par))}</p>{goBack}
      </>:page==="restart"?<>
        <h3>{l.restartTitle}</h3>
        <p>{l.restartBody}</p>
        <Button variant="native" size="unstyled" type="button" className={s.primary} onClick={()=>change(p.current,true)}>{l.restart}</Button>{goBack}
      </>:<>
        <div className={s.largePet}>{pet}</div>
        <h3>{outcome==="won"?(id===40?l.alive:l.won):l.lost}</h3>
        {outcome==="won"&&<Stars number={number} n={starsFor(level,result)}/>}
        <p>{number(result.score)} {l.points} · {l.best} {number(records?.score||0)}</p>
        {outcome==="won"&&id>0&&id<levels.length&&<Button variant="native" size="unstyled" type="button" className={s.primary} onClick={()=>change(String(id+1),!!p.slots[String(id+1)]?.stars)}>{l.nextLevel} →</Button>}
        <Button variant="native" size="unstyled" type="button" className={outcome==="lost"?s.primary:s.alt} onClick={()=>change(p.current,true)}>{l.again}</Button>
        <Button variant="native" size="unstyled" type="button" className={s.alt} onClick={()=>open("map")}>{l.viewMap} · {number(totalStars(p))} ★</Button>
      </>}
    </div>}
    {issue!=="ok"&&<div className={s.alert} role="alert">{issue==="changed"?l.changed:issue==="damaged"?l.damaged:l.offline}</div>}
  </div>
}
