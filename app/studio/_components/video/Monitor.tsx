import { Button } from "@/components/ui/button"
import { Range } from "@/components/ui/range"
import { previewStack,paintStack } from "./layerOutput.ts"
import { layers,levelAt,type Layer } from "./layerState.ts"
import { useEffect, useMemo, useRef, useState } from "react"
import { filmColors, playbackDemo } from "../../../../lib/desktop/video/demoMotion.ts"
import { duration, type Montage, type MixVariant } from "../../../../lib/desktop/video/model.ts"
import { mountedCaptions } from "../../../../lib/desktop/video/captions.ts"
import { originals, proxyTime } from "./media/originals.ts"
import { clock, draw, locate, playSequence, size } from "./player.ts"
import { Glyph, names, PlatformMark, ratio, type Words } from "./ui.tsx"
import { mixGain } from "./render.ts"

export function Monitor({ l, file, url, m, variants, current, time, seek, playing, play, disabled, choose, pan, display, reference }: {
  reference?:Layer[]
  display?:Layer[]
  pan?:{layer?:Layer;place?:(a:Layer,commit:boolean)=>void;reset?:()=>void;factor:number;update:(x:number|null)=>void;commit:(x:number)=>void}
  l: Words, file?: File, url:string, m:Montage, variants:MixVariant[], current:MixVariant, time:number, seek:(t:number)=>void,
  playing:boolean, play:(run:boolean)=>void, disabled:boolean, choose?:(platform:MixVariant["platform"])=>void
}) {
  const video = useRef<HTMLVideoElement>(null)
  const screen = useRef<HTMLDivElement>(null)
  const audio = useRef<{ctx:AudioContext,gain:GainNode} | null>(null)
  const drag=useRef<{layer?:Layer;x:number;y:number;position:number}|null>(null)
  const total = duration(m)
  const captions = useMemo(()=>mountedCaptions(m),[m])
  const [audioState, setAudioState] = useState<"ready" | "unavailable">("ready")
  const unavailable = audioState === "unavailable"
  const stack=layers(m)
  const [divider,setDivider]=useState(50)
  const original=!!reference&&divider===100
  const scene=original?reference:display??stack
  function compareAt(canvas:HTMLCanvasElement,x:number){
    const box=canvas.getBoundingClientRect()
    const width=Math.min(box.width,box.height*canvas.width/canvas.height)
    if(width>0)setDivider(Math.max(0,Math.min(100,Math.round((x-box.left-(box.width-width)/2)*100/width))))
  }
  useEffect(()=>{if(!reference)setDivider(50)},[reference])
  const sources=stack.filter(a=>a.file).map(a=>a.id).join()
  const tracks=useRef<ReturnType<typeof previewStack>|null>(null)
  const refresh=useRef(()=>{})
  // An export opens its own decoders. Let go of the preview's meanwhile; the last picture stays on the canvas.
  const released=disabled&&!playing
  // Coming back, keep that picture until the layers can be drawn with it.
  const holding=useRef(false)
  useEffect(()=>{
    if(!released)return
    holding.current=true
    video.current?.load()
  },[released])
  useEffect(()=>{
    // Also with no layers yet: titles and effects carry no file, so adding one does not run this again.
    if(released)return
    const mounted=previewStack(stack,()=>refresh.current(),()=>setAudioState("unavailable"))
    tracks.current=mounted
    return ()=>{mounted.close();tracks.current=null}
    // Moving, fading or resizing a layer keeps its player. Only a new or removed file replaces it.
  },[sources,released])
  const source = locate(m,time).sourceMs
  const picture = proxyTime(file && originals(file), source)
  useEffect(()=>()=>{ void audio.current?.ctx.close(); audio.current=null },[])
  useEffect(()=>{
    const v = video.current!
    if(!playing) return
    setAudioState("ready")
    const task = new AbortController()
    try {
      if(!audio.current) {
        const ctx = new AudioContext(), gain=ctx.createGain()
        ctx.createMediaElementSource(v).connect(gain).connect(ctx.destination)
        audio.current={ctx,gain}
      }
      void audio.current.ctx.resume().catch(()=>{if(!task.signal.aborted)setAudioState("unavailable")})
      const gain = audio.current.gain
      void playSequence(v,m,time,task.signal,t=>{
        gain.gain.value=mixGain(m,t)*levelAt(original?reference:stack,"base",t)
        seek(t)
      }).catch(()=>{if(!task.signal.aborted)setAudioState("unavailable")}).finally(()=>{ if(!task.signal.aborted)play(false) })
    } catch { setAudioState("unavailable");play(false) }
    return ()=>{task.abort();v.pause()}
    // time is a starting point. Subsequent updates come from the media clock.
  },[playing,m,url,original,reference])
  useEffect(()=>{
    const v=video.current!
    tracks.current?.update(scene,time,playing&&!disabled)
    const paint=()=>{
      if(holding.current&&stack.length&&!tracks.current?.ready(scene,time))return
      if(!released)holding.current=false
      const caption = captions.find(c=>c.startMs<=time && time<c.endMs)
      screen.current?.querySelectorAll("canvas").forEach((canvas,i)=>{
        const paintSide=(values:Layer[])=>draw(canvas,v,variants[i],caption,time,playbackDemo(m),source,ctx=>{
          if(tracks.current)paintStack(ctx,values,time,tracks.current.frames)
        })
        paintSide(scene)
        if(!reference||original||!divider)return
        const ctx=canvas.getContext("2d")
        if(!ctx)return
        const x=Math.round(canvas.width*divider/100)
        ctx.save()
        try{
          ctx.beginPath();ctx.rect(0,0,x,canvas.height);ctx.clip()
          paintSide(reference)
        }finally{ctx.restore()}
        ctx.save()
        ctx.fillStyle=filmColors.layerTitle
        ctx.fillRect(x-1,0,2,canvas.height)
        ctx.restore()
      })
    }
    refresh.current=paint
    const position=()=>{
      if(!playing && Math.abs(v.currentTime-picture/1000)>.0005)v.currentTime=picture/1000
      if(!v.seeking)paint()
    }
    v.addEventListener("seeked",paint)
    v.addEventListener("loadeddata",position)
    if(v.readyState>=1)position()
    return ()=>{v.removeEventListener("seeked",paint);v.removeEventListener("loadeddata",position)}
  },[captions,playing,source,picture,time,variants,disabled,released,scene,reference,original,divider])
  return <section className="cvcut-monitor">
    <video src={released ? undefined : url} ref={video} hidden playsInline preload="auto"/>
    {unavailable && <small role="alert">{l("mix.monitor.playbackFailed")}</small>}
    <div className="cvcut-screens" ref={screen}>
      {variants.map(v=><figure key={v.platform} data-choice={choose&&variants.length>1 ? v.platform===current.platform : undefined}>
        <canvas aria-label={names[v.platform]} data-pan={pan&&!disabled?"on":undefined} data-layered={!!pan?.layer} data-wipe={!!reference}
          onPointerDown={e=>{
            if(reference&&!disabled&&e.isPrimary&&e.button===0){
              e.currentTarget.setPointerCapture(e.pointerId)
              compareAt(e.currentTarget,e.clientX)
              return
            }
            if(!pan||disabled||!e.isPrimary||e.button!==0)return
            play(false)
            e.currentTarget.setPointerCapture(e.pointerId)
            drag.current={layer:pan.layer,x:e.clientX,y:e.clientY,position:v.position}
          }} onPointerMove={e=>{
            if(reference&&e.currentTarget.hasPointerCapture(e.pointerId)){compareAt(e.currentTarget,e.clientX);return}
            const start=drag.current
            if(!pan||!start||!e.currentTarget.hasPointerCapture(e.pointerId))return
            const box=e.currentTarget.getBoundingClientRect()
            if(start.layer){
              const value=(n:number)=>Math.round(Math.max(0,Math.min(100,n)))
              pan.place?.({...start.layer,x:value(start.layer.x+100*(e.clientX-start.x)/box.width),
                y:value(start.layer.y+100*(e.clientY-start.y)/box.height)},false)
              return
            }
            const amount=pan.factor>1?(start.x-e.clientX)/(box.width*(pan.factor-1)):
              (start.y-e.clientY)/(box.height*(1/pan.factor-1))
            pan.update(Math.round(Math.min(1,Math.max(0,start.position+amount))*100)/100)
          }} onPointerUp={e=>{
            if(pan&&drag.current&&e.currentTarget.hasPointerCapture(e.pointerId)){if(pan.layer)pan.place?.(pan.layer,true);else pan.commit(v.position)}
            drag.current=null
          }} onLostPointerCapture={()=>{if(drag.current){pan?.update(null);pan?.reset?.()};drag.current=null}}
          onDoubleClick={()=>pan?.layer?pan.place?.({...pan.layer,x:50,y:50},true):pan?.commit(.5)} width={size(v).width/2} height={size(v).height/2}/>
        <figcaption dir="ltr">{choose&&variants.length>1
          ? <Button variant="native" size="unstyled" type="button" disabled={disabled} aria-pressed={v.platform===current.platform}
              onClick={()=>choose(v.platform)} aria-label={names[v.platform]+" · "+ratio(v.platform)} title={names[v.platform]}>
                <PlatformMark platform={v.platform}/><span>{names[v.platform]}</span>{ratio(v.platform)}</Button>
          : !choose&&<><PlatformMark platform={v.platform}/>{names[v.platform]} · {ratio(v.platform)}</>}</figcaption>
      </figure>)}
    </div>
    {reference&&<div className="cvcut-row mix-wipe" dir="ltr">
      <Button variant="native" size="unstyled" aria-pressed={original} disabled={disabled}
        onClick={()=>setDivider(100)}>{l("mix.workbench.current")}</Button>
      <Range min={0} max={100} data-testid="mix-compare-agent" aria-label={l("mix.result.compare")}
        value={divider} disabled={disabled} onChange={event=>setDivider(+event.target.value)}/>
      <Button variant="native" size="unstyled" aria-pressed={divider===0} disabled={disabled}
        onClick={()=>setDivider(0)}>{l("mix.layers.preview")}</Button>
    </div>}
    <div className="cvcut-row cvcut-transport" dir="ltr">
      <Button variant="native" size="unstyled" data-testid="clip-play" className="primary" disabled={disabled} onClick={()=>play(!playing)}
        aria-label={playing?l("mix.monitor.pause"):l("mix.monitor.play")}><Glyph name={playing?"pause":"play"}/></Button>
      <span>{clock(time)}</span>
      <Range min={0} max={total} value={time} disabled={disabled} data-testid="clip-time"
        aria-label={l("mix.monitor.timelinePosition")} aria-valuetext={clock(time)+" / "+clock(total)}
        onKeyDown={e=>{
          if(e.altKey||e.ctrlKey||e.metaKey||!["ArrowLeft","ArrowRight","ArrowUp","ArrowDown"].includes(e.key))return
          e.preventDefault()
          play(false)
          const delta=(e.key==="ArrowLeft"||e.key==="ArrowDown"?-1:1)*(e.shiftKey?1000:100)
          seek(Math.max(0,Math.min(time+delta,total)))
        }} onChange={e=>{play(false);seek(+e.target.value)}}/>
      <span>{clock(total)}</span>
    </div>
  </section>
}
