import { Button } from "@/components/ui/button"
import { InlineError } from "@/components/ui/screen-states"
import { movieFormat, productName } from "../../../../lib/contracts/mix/names.ts"
import { MixError } from "../../../../lib/desktop/video/error.ts"
import { layers } from "./layerState.ts"
import { renderLayers } from "./layerOutput.ts"
import { useEffect, useRef, useState } from "react"
import { duration, type Montage, type MixVariant } from "../../../../lib/desktop/video/model.ts"
import type { OpenClip } from "./Editor.tsx"
import { clock, size } from "./player.ts"
import { recordingType, recordProof } from "./render.ts"
import { exportOffline } from "./offline.ts"
import { removeSpool } from "./media/exportSpool.ts"
import { nativeExport } from "./media/nativeExport.ts"
import { firstSubFrame } from "../../../../lib/desktop/video/renderPlan.ts"
import { Glyph, names, PlatformMark, ratio, type Words } from "./ui.tsx"

export function ExportPanel({ l, clip, m, v, lock, autoStart, onReady, visible=true }: {
  visible?:boolean
  l: Words, clip: OpenClip, m: Montage, v: MixVariant, lock: (busy: boolean) => void, autoStart?: boolean, onReady?: () => void
}) {
  const [progress, update] = useState<number|null>(null)
  const [result, setResult] = useState("")
  const owned = useRef<{url:string,spool?:string}|null>(null)
  function dispose() {
    const output=owned.current
    if(!output) return
    owned.current=null
    URL.revokeObjectURL(output.url)
    if(output.spool) void removeSpool(output.spool)
  }
  const stem=Array.from(clip.file.name.replace(/\.[^.]*$/,"").replace(/[<>:"/\\|?*\p{Cc}\p{Cf}]/gu,"-").trim()).slice(0,90).join("")
  const filename=(stem||productName)+"-"+v.platform+"."+movieFormat.toLowerCase()
  const player=useRef<HTMLVideoElement>(null)
  const download=useRef<HTMLAnchorElement>(null)
  const action=useRef<HTMLButtonElement>(null)
  const cancel=useRef<HTMLButtonElement>(null)
  const started=useRef(false)
  const [failed, setFailed] = useState("")
  const stack=layers(m), layered=stack.length>0
  const codecs = typeof VideoEncoder!=="undefined" && ((clip.info.audio==="absent"&&!stack.some(a=>a.sound)) || "AudioEncoder" in window)
  const task = useRef<AbortController|null>(null)
  const output = size(v), running = progress!==null
  useEffect(()=>{if(!visible)player.current?.pause()},[visible])
  useEffect(()=>{
    if(!visible||autoStart)return
    if(running){started.current=true;cancel.current?.focus()}
    else if(started.current){
      started.current=false
      const el=result?download.current:action.current
      el?.focus({preventScroll:true});el?.scrollIntoView({block:"nearest"})
    }
  },[visible,autoStart,running,result])
  const invalidPiece=firstSubFrame(m.segments)
  // Parents key this panel by revision and format. Cleanup aborts stale jobs.
  useEffect(()=>{
    const timer = autoStart && invalidPiece === -1 && (codecs || (!layered&&recordingType()))
      ? window.setTimeout(()=>void render(!codecs), 0) : undefined
    return ()=>{clearTimeout(timer);task.current?.abort();task.current=null}
  },[autoStart])
  useEffect(()=>()=>dispose(),[])
  // Cancel gives the editor back at once, even when the encoder never answers. Whatever it still sends belongs to nobody.
  function giveUp() {
    const left=task.current
    if(!left)return
    task.current=null
    left.abort()
    update(null);lock(false)
  }
  async function render(record=false) {
    if(running || task.current)return
    const controller = new AbortController()
    task.current=controller
    dispose()
    lock(true);update(0);setFailed("");setResult("")
    const spool=!record && duration(m)>=20_000 ? globalThis.crypto?.randomUUID?.() : undefined
    try {
      const {signal}=controller
      const tell=(ms:number)=>{if(!signal.aborted)update(ms)}
      type MixExportHost={codevalancheDesktop?:{windowControls?:{mixExport?:Parameters<typeof nativeExport>[0]}}}
      const invoke=(window as Window & MixExportHost).codevalancheDesktop?.windowControls?.mixExport
      const ms=duration(m)
      let blob:Blob|undefined
      if (!layered && !record && invoke && clip.info.audio==="absent") {
        const start=performance.now()
        const native=await nativeExport(invoke,{source:clip.file,hasAudio:false,variant:v,spoolId:spool,
          history:{present:m,sourceDurationMs:Math.round(clip.info.duration*1000)},signal,
          progress:percent=>tell(Math.floor(ms*percent/100)),
        })
        if(native){
          try{
            await verifyMovie(native.blob,output,ms,signal,85)
            blob=native.blob
            window.dispatchEvent(new CustomEvent("mix:export",{detail:{path:"native",codec:"h264",
              hardwareReported:native.stats.hardwareReported,frames:native.stats.frames,disk:!!native.spoolId,
              elapsedMs:Math.round(performance.now()-start)}}))
          }catch{
            if(native.spoolId) await removeSpool(native.spoolId)
            signal.throwIfAborted()
          }
        }
      }
      if (!blob) {
        signal.throwIfAborted()
        blob = layered ? await renderLayers(clip.file,m,v,signal,tell,clip.info.audio==="absent",spool) : record ? await recordProof(clip.url,m,v,signal,tell) :
          await exportOffline(clip.file,clip.url,m,v,signal,tell,clip.info.audio==="absent",spool)
        await verifyMovie(blob,output,ms,signal,record?170:85)
      }
      if(!controller.signal.aborted){
        const url=URL.createObjectURL(blob)
        owned.current={url,spool}
        setResult(url)
        onReady?.()
      }
    } catch (e) { if(!controller.signal.aborted)setFailed(e instanceof Error&&e.message==="timing"?
      l("mix.export.durationMismatch") :
      l("mix.export.failed")) }
    finally {
      if(spool && owned.current?.spool!==spool) void removeSpool(spool)
      if(task.current===controller){task.current=null;update(null);lock(false)}
    }
  }
  return <section className="cvcut-panel">
    <h3><PlatformMark platform={v.platform}/>{names[v.platform]} · <bdi>{ratio(v.platform)}</bdi> · <bdi>{clock(duration(m))}</bdi></h3>
    <strong dir="ltr">{output.width} × {output.height} · {movieFormat}</strong>
    {!autoStart && <small>{codecs ? l("mix.export.localExport") :
        l("mix.export.keepVisible")}</small>}
    {invalidPiece!==-1 ? <InlineError>{l("mix.export.sectionPrefix")}{invalidPiece+1}{l("mix.export.noFrameSuffix")}</InlineError> : running ? <>
      <progress aria-label={l("mix.workbench.export")} max={duration(m)} value={progress}/>
      <span role="status" dir="ltr">{Math.min(99,Math.floor(progress*100/duration(m)))}% · {clock(progress)+" / "+clock(duration(m))}</span>
      {<Button variant="native" size="unstyled" ref={cancel} data-testid="clip-cancel-export" onClick={giveUp}>{clip.recordText("cancel")}</Button>}
    </> : !codecs&&(layered||!recordingType()) ? <p>{l("mix.export.unsupported")}</p> :
      !result && <Button variant="native" size="unstyled" ref={action} className="primary" data-testid="clip-render" onClick={()=>void render(!codecs)}><Glyph name="film"/>
        {autoStart?clip.recordText("exportMovie"):codecs?l("mix.export.createMp4"):l("mix.export.createProof")}</Button>}
    {failed && <p role="alert">{failed}</p>}
    {failed && !layered && codecs && recordingType() && <><Button variant="native" size="unstyled" data-testid="clip-proof" onClick={()=>void render(true)}>
      {l("mix.export.realTimeProof")}</Button>
      <small>{l("mix.export.timingHint")}</small></>}
    {result && <>
      {!autoStart && <video ref={player} src={result} controls playsInline preload="metadata" data-testid="clip-output" aria-label={l("mix.export.exported")}/>}
      {!autoStart&&<small className="cvcut-output-file" title={filename} dir="auto">{filename}</small>}
      <a ref={download} className="primary" data-testid="clip-download" href={result} title={filename} download={filename}><Glyph name="save"/>{clip.recordText("exportMovie")} · {movieFormat}</a>
    </>}
    {clip.take && <a href={clip.url} data-testid="record-source" download="Codevalanche-demo.mp4"><Glyph name="save"/>{clip.recordText("source")}</a>}
  </section>
}

// Reopen the actual result. A busy recorder can run far past the last intended cut.
async function verifyMovie(blob:Blob, output:{width:number,height:number}, ms:number, signal:AbortSignal, tolerance:number){
  signal.throwIfAborted()
  const url=URL.createObjectURL(blob), video=document.createElement("video")
  let timer:number|undefined
  let cancel:()=>void=()=>{}
  try{
    await new Promise<void>((resolve,reject)=>{
      cancel=()=>reject(new MixError("unreadable"))
      signal.addEventListener("abort",cancel,{once:true})
      timer=window.setTimeout(cancel,15000)
      video.onloadeddata=()=>resolve()
      video.onerror=cancel;video.muted=true;video.preload="auto";video.src=url
    })
    if(video.videoWidth!==output.width||video.videoHeight!==output.height)throw new MixError("size")
    if(!Number.isFinite(video.duration)||Math.abs(1000*video.duration-ms)>tolerance)throw new MixError("timing")
  }finally{
    clearTimeout(timer);signal.removeEventListener("abort",cancel)
    video.onloadeddata=video.onerror=null;video.removeAttribute("src");video.load();URL.revokeObjectURL(url)
  }
}
