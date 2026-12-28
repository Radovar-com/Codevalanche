import { Button } from "@/components/ui/button"
import { measure } from "./measure.ts"
import { useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from "react"
import { Lanes,type LayerTools } from "./LayerPanel.tsx"
import { ZoomIn, ZoomOut } from "../../../../components/ui/icons/definitions"
import { mountedCaptions } from "../../../../lib/desktop/video/captions.ts"
import "./studioCut.css"
import type { ClipAnalysis } from "./media/analyze.ts"
import { duration, type Montage, type Proposal } from "../../../../lib/desktop/video/model.ts"
import { clock, localTime, locate } from "./player.ts"
import { Glyph, type Words } from "./ui.tsx"

export function Timeline({ tools,editingLayers,base,l, pro, trim, textAt, append, m, time, info, seek, move, marker, highlights, disabled }: {
  tools?:LayerTools;editingLayers?:boolean;base?:()=>void
  pro?:boolean;trim?:(a:number,b:number)=>void;textAt?:(ms:number)=>void
  append?:()=>void, l: Words, m: Montage, time: number, info: ClipAnalysis, seek: (ms:number)=>void,
  move: (id:string, to:number)=>void, marker: number, highlights: Proposal[], disabled: boolean
}) {
  const total = duration(m), at = locate(m,time), mark = localTime(m,marker)
  const [pointer, setPointer] = useState<{ms:number;width:number}|null>(null)
  const cue=disabled||!pointer?null:Math.min(pointer.ms,total)
  // Leave the rest of the scale visible while the time label follows the pointer.
  function overlapsCue(i:number){
    if(cue===null||!pointer)return false
    const width=pointer.width
    const x=Math.max(32,Math.min(width-32,cue/total*width))
    return Math.abs(x-i*width/5)<(i===0||i===5?88:64)
  }
  // The ruler mirrors the accessible transport slider. Segment dragging still reorders.
  function point(event:PointerEvent<HTMLElement>,commit:boolean) {
    if(disabled || !event.isPrimary)return
    const area=event.currentTarget.parentElement
    if(!area)return
    const box=area.getBoundingClientRect()
    const ms=Math.min(total,Math.max(0,Math.round((event.clientX-box.left)*total/box.width)))
    setPointer({ms,width:box.width})
    if(commit)seek(ms)
  }
  const scrub={
    onPointerDown(event:PointerEvent<HTMLElement>){
      if(disabled||event.button!==0||!event.isPrimary)return
      event.currentTarget.setPointerCapture(event.pointerId)
      point(event,true)
    },
    onPointerMove(event:PointerEvent<HTMLElement>){point(event,event.currentTarget.hasPointerCapture(event.pointerId))},
    onPointerUp(event:PointerEvent<HTMLElement>){if(event.currentTarget.hasPointerCapture(event.pointerId))point(event,true)},
    onLostPointerCapture(){setPointer(null)},
    onPointerLeave(event:PointerEvent<HTMLElement>){if(!event.currentTarget.hasPointerCapture(event.pointerId))setPointer(null)},
  }
  const [zoom,setZoom]=useState(1)
  const scroll=useRef<HTMLDivElement>(null)
  const anchor=useRef(0)
  const [edge,setEdge]=useState<{left:boolean;value:number;source:Montage}|null>(null)
  const clip=at.segment
  const length=clip.endMs-clip.startMs
  const captions=useMemo(()=>pro?mountedCaptions(m):[],[m,pro])
  const peaks=useMemo(()=>{
    if(!pro||!info.peaks)return ""
    const samples=info.peaks
    const bars=Math.min(4096,Math.round(320*zoom))
    const path=[]
    for(let i=0;i<bars;i++){
      const n=locate(m,i*total/bars)
      const first=Math.floor(n.sourceMs/20)
      const last=Math.ceil(Math.min(n.segment.endMs,n.sourceMs+total/bars)/20)
      let peak=0
      for(let j=first;j<last;j++)peak=Math.max(peak,samples[j]??0)
      const h=Math.round(Math.min(1,peak*(m.sound?.gain??1))*14)
      path.push("M"+(i*3+1)+" "+(15-h)+"v"+(h*2+1))
    }
    return path.join("")
  },[m,info,zoom,pro,total])
  function scale(next:number){
    const node=scroll.current
    if(!node||disabled)return
    const x=(node.scrollWidth-10)*time/total-node.scrollLeft
    anchor.current=x>=0&&x<node.clientWidth?x:node.clientWidth/2
    setZoom(next)
  }
  useLayoutEffect(()=>{
    const node=scroll.current
    if(node)node.scrollLeft=(node.scrollWidth-10)*time/total-anchor.current
  },[zoom])
  useLayoutEffect(()=>{
    const node=scroll.current
    if(!pro||!node||edge)return
    const x=(node.scrollWidth-10)*time/total-node.scrollLeft
    if(x<0||x>node.clientWidth-8)node.scrollLeft+=x-node.clientWidth*.3
  },[time,total,pro])
  function handle(left:boolean){
    const label=l(left?"mix.workbench.keepFromHere":"mix.workbench.keepUntilHere")
    const first=clip.startMs+(left?0:34),last=clip.endMs-(left?34:0)
    const value=edge&&edge.source===m&&edge.left===left?edge.value:(left?first:last)
    function drag(e:PointerEvent<HTMLSpanElement>){
      const box=e.currentTarget.parentElement!.getBoundingClientRect()
      const v=Math.max(first,Math.min(last,Math.round((e.clientX-box.x)*total/box.width-at.offset+clip.startMs)))
      setEdge({left,value:v,source:m})
      return v
    }
    function finish(v:number){
      setEdge(null)
      if(!disabled&&(left?v>first:v<last))trim?.(left?v:first-34,left?last+34:v)
    }
    return <span data-testid={left?"clip-handle-in":"clip-handle-out"} key={left?"in":"out"}
      className="cvcut-handle" data-left={left} aria-label={label} title={label} role="slider" tabIndex={0}
      aria-valuemin={first} aria-valuemax={last} aria-valuenow={value} aria-valuetext={clock(value)}
      ref={measure({"--x":(at.offset+value-clip.startMs)*100/total+"%"})}
      onKeyDown={e=>{
        if(e.key==="Escape"){e.preventDefault();setEdge(null);return}
        if(e.key!=="ArrowLeft"&&e.key!=="ArrowRight")return
        e.preventDefault();e.stopPropagation()
        finish(Math.max(first,Math.min(last,value+(e.key==="ArrowLeft"?-1:1)*(e.shiftKey?1000:100))))
      }}
      onPointerDown={e=>{
        if(e.button!==0||!e.isPrimary||disabled)return
        e.preventDefault()
        seek(time)
        e.currentTarget.setPointerCapture(e.pointerId)
        setEdge({left,value,source:m})
      }}
      onPointerMove={e=>{if(edge?.source===m&&e.currentTarget.hasPointerCapture(e.pointerId))drag(e)}}
      onPointerUp={e=>{
        if(edge?.source===m&&e.currentTarget.hasPointerCapture(e.pointerId))finish(value)
      }}
      onLostPointerCapture={()=>setEdge(null)} onPointerCancel={()=>setEdge(null)}/>
  }
  let offset = 0
  return <div className="cvcut-track" data-stacked={!!tools?.stack.length}>
    <div className="cvcut-row">
      <strong>{l("mix.timeline.heading")} · {edge&&edge.source===m?clock(edge.value):clock(total)}</strong>
      <small>{l("mix.timeline.sharedEdits")}</small>
      <span className="cvcut-grow"/>
      {pro&&<span className="cvcut-scale" dir="ltr">
        <Button variant="native" size="unstyled" data-testid="clip-zoom-out" title={l("mix.timeline.zoomOut")} aria-label={l("mix.timeline.zoomOut")}
          disabled={zoom===1||disabled} onClick={()=>scale(zoom/2)}><ZoomOut size="md"/></Button>
        <output>{zoom}×</output>
        <Button variant="native" size="unstyled" data-testid="clip-zoom-in" title={l("mix.timeline.zoomIn")} aria-label={l("mix.timeline.zoomIn")}
          disabled={zoom===16||disabled} onClick={()=>scale(zoom*2)}><ZoomIn size="md"/></Button>
      </span>}
      {append&&<Button variant="native" size="unstyled" data-testid="clip-append" title={l("mix.pieces.add")} aria-label={l("mix.pieces.add")}
        disabled={disabled||m.segments.length>=256} onClick={append}><Glyph name="add"/></Button>}
      {m.segments.length>1&&<span className="cvcut-move" dir="ltr">
      <Button variant="native" size="unstyled" title={l("mix.timeline.moveLeft")} disabled={disabled || at.index===0} aria-label={l("mix.timeline.moveLeft")} onClick={()=>move(at.segment.id,at.index-1)}><Glyph name="left"/></Button>
      <Button variant="native" size="unstyled" title={l("mix.timeline.moveRight")} disabled={disabled || at.index===m.segments.length-1} aria-label={l("mix.timeline.moveRight")} onClick={()=>move(at.segment.id,at.index+1)}><Glyph name="right"/></Button>
      </span>}
    </div>
    <div className="cvcut-scroll" ref={scroll}>
      <div ref={measure({"--min":Math.max(300, m.segments.length*70)+"px","--zoom":zoom*100+"%"})}>
        <div className="cvcut-ruler" aria-hidden="true" data-locked={disabled} {...scrub}>
          {Array.from({length:6},(_,i)=><span key={i} data-covered={overlapsCue(i)} ref={measure({"--x":i*20+"%"})}>{clock(total*i/5)}</span>)}
          {!disabled&&cue!==null&&<b className="cvcut-cue" ref={measure({"--x":`clamp(32px, ${cue/total*100}%, 100% - 32px)`})}>{clock(cue)}</b>}
        </div>
        {captions.length>0&&<div className="cvcut-cues">{captions.map((c,i)=>
          <Button variant="native" size="unstyled" key={i} title={c.text} dir="auto" disabled={disabled} onClick={()=>textAt?.(c.startMs)}
            ref={measure({"--x":c.startMs*100/total+"%","--w":(c.endMs-c.startMs)*100/total+"%"})}>{c.text}</Button>)}</div>}
        {tools&&<Lanes tools={tools} picture open={!!editingLayers}/>}
        <div className="cvcut-lane" data-peaks={!!peaks}>
          {m.segments.map((seg,i) => {
            const start = offset, length = seg.endMs-seg.startMs
            offset += length
            const frames = info.thumbnails.filter(t=>t.time*1000>=seg.startMs&&t.time*1000<seg.endMs)
            const thumb = frames.length ? frames : info.thumbnails.length ? [info.thumbnails.reduce((a,b)=>Math.abs(a.time*1000-seg.startMs)<Math.abs(b.time*1000-seg.startMs)?a:b)] : []
            return <Button variant="native" size="unstyled" key={seg.id} aria-pressed={!editingLayers&&i===at.index} data-testid={"clip-segment-"+i}
              aria-label={String(i+1)+" · "+clock(seg.startMs)+" – "+clock(seg.endMs)} disabled={disabled}
              ref={measure({"--span":length/total*100+"%"})} draggable={!disabled}
              onDragStart={e=>{ e.dataTransfer.effectAllowed="move";e.dataTransfer.setData("application/x-cv-segment",seg.id) }}
              onDragOver={e=>{ if(e.dataTransfer.types.includes("application/x-cv-segment"))e.preventDefault() }}
              onDrop={e=>{e.preventDefault();const id=e.dataTransfer.getData("application/x-cv-segment");if(m.segments.some(s=>s.id===id))move(id,i)}}
              onClick={e=>{if(editingLayers)base?.();const box=e.currentTarget.getBoundingClientRect();seek(start+(e.detail?Math.min(length-1,Math.max(0,Math.floor((e.clientX-box.x)/box.width*length))):0))}}>
              <span className="cvcut-thumbs">{thumb.map((t,j)=><img key={j} src={t.url} alt="" draggable={false}/>)}</span>
              <span>{i+1} <bdi>· {clock(length)}</bdi></span>
              {highlights.map(({op},j)=>{
                if(op.type!=="cut")return null
                const a=Math.max(seg.startMs,op.startMs),b=Math.min(seg.endMs,op.endMs)
                return b>a?<i key={j} className="cvcut-hatch" ref={measure({"--at":(a-seg.startMs)*100/length+"%","--span":(b-a)*100/length+"%"})}/>:null
              })}
            </Button>
          })}
          {pro&&!editingLayers&&!disabled&&length>34&&trim&&<>
            {handle(true)}{handle(false)}
            {edge&&edge.source===m&&<span className="cvcut-trim-zone" ref={measure({
              "--x":(at.offset+(edge.left?0:edge.value-clip.startMs))*100/total+"%",
              "--w":(edge.left?edge.value-clip.startMs:clip.endMs-edge.value)*100/total+"%"})}/>}
          </>}
          {mark!==null&&<span className="cvcut-marker" ref={measure({"--at":mark/total*100+"%"})}/>}
          {!disabled&&cue!==null&&<span className="cvcut-guide" ref={measure({"--x":cue/total*100+"%"})}/>}
          <span className="cvcut-needle" aria-hidden="true" data-locked={disabled} {...scrub} ref={measure({"--at":time/total*100+"%"})}/>
        </div>
        {peaks&&<div className="cvcut-wave-strip" data-testid="clip-waveform" aria-hidden="true" {...scrub}>
          <svg width="100%" height="100%" preserveAspectRatio="none" viewBox={"0 0 "+Math.round(320*zoom)*3+" 30"}>
            <path d={peaks} fill="none" stroke="currentColor" strokeWidth="2"/>
          </svg>
        </div>}
        {tools&&<Lanes tools={tools} picture={false} open={!!editingLayers}/>}
      </div>
    </div>
  </div>
}
