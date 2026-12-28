import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { useEffect, useRef, useState } from "react"
import { maxSourceBytes } from "../../../../lib/desktop/video/renderPlan.ts"
import { maxSegments } from "../../../../lib/desktop/video/timeline.ts"
import { duration, type MixHistory, type MixPlatform } from "../../../../lib/desktop/video/model.ts"
import { layers, visual } from "./layerState.ts"
import { maxClipSeconds, ClipMediaError } from "./media/activity.ts"
import { analyze, type ClipAnalysis } from "./media/analyze.ts"
import { assembled, inspect, join, videoPart, type SourcePart, type Extend } from "./media/join.ts"
import { originalBytes, originals } from "./media/originals.ts"
import { fileLimit } from "../../../../lib/contracts/mix/names.ts"
import { MixError } from "../../../../lib/desktop/video/error.ts"
import { Choice, inUnit, Glyph, names, PlatformMark, ratio, type Words } from "./ui.tsx"
import { clock } from "./player.ts"
import "./assembly.css"

type MixFileRow={id:number;file:File;part?:SourcePart;issue?:string}
export type MixSelection={files:File[];current?:Extend&{file:File;info:ClipAnalysis}}
export type Assembly={file:File;info:ClipAnalysis;history:MixHistory;platform:MixPlatform;marker?:number}
export function MixAssembly({l,selection,accept,platform,cancel,commit}:{
  l:Words;selection:MixSelection;accept:string;platform:MixPlatform;cancel:()=>void;commit:(product:Assembly)=>void
}){
  const first=selection.current
  const end=first?duration(first.history.present):0
  const overhang=first?layers(first.history.present).filter(a=>a.start+a.length>end &&
    ((visual(a)&&!a.hidden)||(!a.muted&&(a.sound||a.kind==="level")))):[]
  const fixed=first?1:0
  const [rows,set]=useState<MixFileRow[]>(()=>[...(first?[{id:0,file:first.file,part:videoPart(first.file,first.info)}]:[]),
    ...selection.files.map((file,i)=>({file,id:i+1}))])
  const counter=useRef(rows.length+1)
  const [error,warn]=useState("")
  const [progress,report]=useState<number|null>(null)
  const busy=progress!==null
  const job=useRef<AbortController|null>(null)
  const list=useRef<HTMLOListElement>(null)
  const picker=useRef<HTMLInputElement>(null)
  const add=useRef<HTMLButtonElement>(null)
  const active=rows.find(row=>!row.part&&!row.issue)
  const bytes=originalBytes(rows.map(r=>r.file))
  const total=rows.reduce((s,r)=>s+(r.part?.ms??0),0)
  const blocked=bytes>maxSourceBytes?l("mix.editor.fileTooLarge"):total>maxClipSeconds*1000?l("mix.editor.tooLong"):""
  const drag=useRef<number|null>(null)
  const used=first?Math.max(first.history.present.segments.length,originals(first.file)?.length??0):0
  const full=maxSegments-used+fixed
  useEffect(()=>{
    add.current?.focus({preventScroll:true})
    return ()=>{job.current?.abort();job.current=null}
  },[])
  useEffect(()=>{
    if(!active||blocked)return
    const task=new AbortController()
    const finish=(patch:Partial<MixFileRow>)=>{
      if(!task.signal.aborted)set(prev=>prev.map(r=>r.id===active.id?{...r,...patch}:r))
    }
    void inspect(active.file,task.signal).then(part=>finish({part}),e=>finish({issue:
      e instanceof ClipMediaError&&e.code==="duration"?l("mix.editor.tooLong"):
      e instanceof MixError&&e.code==="audio_unverified"?l("mix.assistant.audioUnavailable"):l("mix.batch.unreadable")}))
    return ()=>task.abort()
  },[active,blocked,l])
  function append(files:File[]){
    if(!files.length||busy)return
    if(rows.length+files.length>full){warn(l("mix.pieces.files")+" · "+rows.length+" / "+full);return}
    const extra=files.map(file=>({id:counter.current++,file}))
    set(prev=>[...prev,...extra]);warn("")
  }
  function move(i:number,to:number){
    if(i===to||i<fixed||to<fixed||to>=rows.length||busy)return
    const order=rows.slice()
    order.splice(to,0,order.splice(i,1)[0])
    set(order);warn("")
    requestAnimationFrame(()=>list.current?.children[to]?.querySelector<HTMLButtonElement>("button:enabled:not([role=combobox])")?.focus())
  }
  function stop(){
    if(!busy){cancel();return}
    job.current?.abort();job.current=null;report(null)
  }
  async function build(){
    if(job.current||blocked||active||rows.length<=fixed||rows.some(r=>!r.part))return
    const task=new AbortController()
    job.current=task;report(0);warn("")
    const parts=rows.map(r=>r.part!)
    try{
      const history=assembled(parts,platform,l("mix.pieces.add"),first)
      const file=await join(parts,platform,task.signal,t=>{if(!task.signal.aborted)report(Math.floor(95*t/total))})
      const info=await analyze(file,task.signal)
      if(Math.round(info.duration*1000)!==total||parts.some(p=>p.audio)&&info.audio!=="decoded")
        throw new MixError("duration")
      if(!task.signal.aborted)commit({file,info,history,platform,marker:first?.marker})
    }catch(e){
      if(!task.signal.aborted)warn(e instanceof MixError&&e.code==="size"?l("mix.editor.fileTooLarge"):l("mix.export.failed"))
    }finally{
      if(job.current===task){job.current=null;report(null)}
    }
  }
  return <section className="cvcut-assembly" data-testid="clip-files" onKeyDown={e=>{
    if(e.key==="Escape"&&!e.nativeEvent.isComposing){e.preventDefault();e.stopPropagation();stop()}
  }} onDragOver={e=>e.preventDefault()} onDrop={e=>{
    e.preventDefault();append(Array.from(e.dataTransfer.files))
  }}>
    <div className="cvcut-row">
      <h2>{l("mix.timeline.heading")}</h2><span className="cvcut-grow"/>
      <PlatformMark platform={platform}/><bdi>{names[platform]} · {ratio(platform)}</bdi>
    </div>
    <div className="cvcut-total"><span>{l("mix.pieces.files")} · {rows.length}</span>
      <bdi dir="ltr">{clock(total)} / 05:00</bdi><bdi>{(bytes/1048576).toFixed(1)+" / "+fileLimit}</bdi></div>
    {overhang.length>0&&<div role="status" className="mix-assembly-overhang">
      <strong>{l("mix.layers.outside")} · <bdi dir="ltr">{clock(end)}</bdi></strong>
      {overhang.map(a=><div key={a.id}><bdi>{a.file?.name||a.text}</bdi>
        <bdi dir="ltr">{clock(Math.max(a.start,end))} – {clock(a.start+a.length)}</bdi></div>)}
    </div>}
    <ol ref={list}>{rows.map(({file,id,part,issue},i)=><li key={id} draggable={!busy&&i>=fixed}
      data-testid={"clip-file-"+i} onDragStart={e=>{drag.current=i;e.dataTransfer.setData("text/plain",String(i+1))}}
      onDragEnd={()=>{drag.current=null}} onDrop={e=>{
        if(drag.current!==null){e.preventDefault();move(drag.current,i);drag.current=null}
      }}>
      <bdi>{i+1}</bdi>
      {part?<img alt="" draggable={false} src={part.poster}/>:<Glyph name="file"/>}
      <div className="cvcut-media-name"><strong dir="auto" title={file.name}>{file.name}</strong>
        {part?<small dir="ltr">{clock(part.ms)} · {part.width} × {part.height}{part.audio&&<Glyph name="sound"/>}</small>:
          issue?<small role="alert">{issue}</small>:<small>{l("mix.pieces.processing")}</small>}
      </div>
      {i>=fixed&&<>
        {part?.photo&&<Choice disabled={busy} aria-label={l("mix.result.duration")+" · "+file.name}
          value={String(part.ms)} change={ms=>set(rows.map(r=>r.id===id?{...r,part:{...part,ms:Number(ms)}}:r))}
          groups={[{options:[1,2,3,4,5,6,8,10,15,20,30].map(n=>[String(n*1000),inUnit(l,n,"second")])}]}/>}
        {rows.length>fixed+1&&<>
          <Button variant="native" size="unstyled" disabled={busy||i===fixed} data-testid={"clip-up-"+i} aria-label={l("mix.pieces.up")+" · "+file.name}
            onClick={()=>move(i,i-1)}><Glyph name="left"/></Button>
          <Button variant="native" size="unstyled" disabled={busy||i===rows.length-1} data-testid={"clip-down-"+i} aria-label={l("mix.pieces.down")+" · "+file.name}
            onClick={()=>move(i,i+1)}><Glyph name="right"/></Button>
        </>}
        <Button variant="native" size="unstyled" disabled={busy} data-testid={"clip-drop-"+i} aria-label={l("mix.pieces.remove")+" · "+file.name}
          onClick={()=>{warn("");set(rows.filter(r=>r.id!==id));add.current?.focus()}}><Glyph name="close"/></Button>
      </>}
    </li>)}</ol>
    <Input variant="bare" type="file" ref={picker} multiple hidden accept={accept} onChange={e=>{
      append(Array.from(e.currentTarget.files??[]));e.currentTarget.value=""
    }}/>
    <Button variant="native" size="unstyled" ref={add} type="button" className="cvcut-pick-more" disabled={busy||rows.length>=full}
      onClick={()=>picker.current?.click()}><Glyph name="add"/>{l("mix.pieces.add")}</Button>
    {(blocked||error)&&<p role="alert">{blocked||error}</p>}
    <footer className="cvcut-row">
      <Button variant="native" size="unstyled" onClick={stop} data-testid="clip-files-cancel">{l("mix.recent.cancel")}</Button>
      <span className="cvcut-grow"/>
      {busy?<div role="status">{l("mix.pieces.processing")} {progress}%<progress value={progress} max={100}/></div>:
        <Button variant="native" size="unstyled" className="primary" data-testid="clip-join" disabled={!!blocked||rows.length<=fixed||rows.some(r=>!r.part)}
          onClick={()=>void build()}>{l("mix.pieces.edit")}<Glyph name="right" turns/></Button>}
    </footer>
  </section>
}
