import { Button } from "@/components/ui/button"
import { useContext, useLayoutEffect, useRef, useState } from "react"
import { CreativeVisible } from "../studioCreativeDock"
import { duration, type MixHistory, type MixPlatform } from "../../../../lib/desktop/video/model.ts"
import { recall } from "./recall.ts"
import { measure } from "./measure.ts"
import { Monitor } from "./Monitor.tsx"
import { clock, localTime } from "./player.ts"
import type { Words } from "./ui.tsx"

export function MixHistoryBrowser({history:h, platform, sourceTime, url, l, close}:{
  history:MixHistory; platform:MixPlatform; sourceTime:number; url:string; l:Words
  close:(next?:MixHistory)=>void
}) {
  const versions=[...h.past,h.present,...h.future.slice().reverse()]
  const labels=[l("mix.timeline.heading"),...h.pastLabels,...h.futureLabels.slice().reverse()]
  const current=h.past.length
  const [index,select]=useState(current)
  const [playback,setPlayback]=useState<"paused"|"playing">("paused")
  const playing=playback==="playing"
  const play=(on:boolean)=>setPlayback(on?"playing":"paused")
  const [time,seek]=useState(()=>localTime(h.present,sourceTime)??0)
  const holder=useRef<HTMLDivElement>(null)
  const visible=useContext(CreativeVisible)
  useLayoutEffect(()=>{ if(!visible)play(false) },[visible])
  useLayoutEffect(()=>{
    const row=holder.current?.querySelector<HTMLButtonElement>('[aria-pressed=true]')
    row?.focus({preventScroll:true})
    row?.scrollIntoView({block:"nearest",inline:"nearest"})
  },[index])
  const m=versions[index]
  const variant=m.variants.find(v=>v.platform===platform)??m.variants[0]
  function pick(n:number) {
    play(false)
    seek(localTime(versions[n],sourceTime)??0)
    select(n)
  }
  function restore() {
    close(recall(h,index,l("mix.workbench.restore")))
  }
  return <section className="cvcut-history" data-testid="clip-history-preview" aria-label={l("mix.workbench.history")}>
    <div className="cvcut-view">
      <Monitor key={index} l={l} url={url} m={m} current={variant} variants={[variant]} time={time}
        seek={seek} playing={playing} play={play} disabled={false}/>
    </div>
    <div className="cvcut-log"><h3>{l("mix.workbench.history")}</h3>
    <div className="cvcut-history-list" ref={holder} onKeyDown={e=>{
      const n=e.key==="ArrowUp"?index+1:e.key==="ArrowDown"?index-1:e.key==="Home"?versions.length-1:e.key==="End"?0:-1
      if(n<0||n>=versions.length||e.altKey||e.ctrlKey||e.metaKey||e.shiftKey)return
      e.preventDefault()
      pick(n)
    }}>
      {versions.map((v,n)=><Button variant="native" size="unstyled" type="button" key={n} data-testid={"clip-revision-"+n}
        aria-current={n===current?"step":undefined} aria-pressed={index===n} onClick={()=>pick(n)}>
        <span><bdi>{n+1}</bdi> · {labels[n]}{n===current&&<em>{l("mix.workbench.current")}</em>}
          <small><bdi dir="ltr">{clock(duration(v))}</bdi> · {l("mix.workbench.section")} × {v.segments.length}</small>
          <span className="cvcut-mini-track" dir="ltr" aria-hidden="true">
            {v.segments.map(part=><i key={part.id} ref={measure({"--share":String(part.endMs-part.startMs)})}/>)}
          </span></span>
      </Button>).reverse()}
    </div>
    <footer className="cvcut-row">
      <Button variant="native" size="unstyled" data-testid="clip-history-cancel" onClick={()=>close()}>{l("mix.recent.cancel")}</Button>
      <Button variant="native" size="unstyled" className="primary" data-testid="clip-history-restore" disabled={index===current}
        onClick={restore}>{l("mix.workbench.restore")}</Button>
    </footer></div>
  </section>
}
