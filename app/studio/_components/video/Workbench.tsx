import { Button } from "@/components/ui/button"
import { flushSync } from "react-dom"
import { registerVideoQuit } from "./quit.ts"
import { Input } from "@/components/ui/input"
import { Range } from "@/components/ui/range"
import { mixKeys } from "../../../../lib/contracts/mix/names.ts"
import { LayerPanel,Layers,useLayerTools } from "./LayerPanel.tsx"
import { localId } from "./layerProjects.ts"
import { inherit,layers } from "./layerState.ts"
import { CreativeVisible, StudioCreativeDock } from "../studioCreativeDock"
import { closeCodevalancheStudioHomeBoard } from "../codevalancheStudioHomeBoardsStore.ts"
import { showToast } from "@/components/ui/toast"
import { MixProject, useMixChoice } from "./modelChoice.ts"
import { useCallback, useContext, useLayoutEffect, useEffect, useRef, useState, type KeyboardEvent } from "react"
import {
  init, apply, undo, redo, applyProposals, duration, defaultVariant,
  type MixHistory, type Operation, type MixPlatform, type Proposal, type MixVariant
} from "../../../../lib/desktop/video/model.ts"
import type { Extend } from "./media/join.ts"
import type { OpenClip } from "./Editor.tsx"
import type { MixRecent } from "./storage.ts"
import { measure } from "./measure.ts"
import { locate, localTime, clock } from "./player.ts"
import { Glyph, names, PlatformMark, platforms, ratio, type Words } from "./ui.tsx"
import { ResultView } from "./ResultView.tsx"
import { PostPanel, postEdit, type PostDraft } from "./PostPanel.tsx"
import { Assistant } from "./Assistant.tsx"
import { AgentDecision } from "./AgentDecision.tsx"
import { OriginalFiles } from "./OriginalFiles.tsx"
import { Director } from "./Director.tsx"
import { slip } from "./slip.ts"
import { Timeline } from "./Timeline.tsx"
import { AudioLines, Clock, Crop, FileText, SkipBack, SkipForward, Trash2 } from "../../../../components/ui/icons/definitions"
import { MixHistoryBrowser } from "./MixHistory.tsx"
import { Monitor } from "./Monitor.tsx"
import { Captions, finishedCaption, type PendingCaption } from "./Captions.tsx"
import { Track } from "./audio/Track.tsx"
import { ExportPanel } from "./ExportPanel.tsx"
import { recordedHistory, removePhrase } from "../../../../lib/desktop/video/demo.ts"
import type { Caption } from "../../../../lib/desktop/video/captions.ts"

export function Workbench({ l, clip, dirty, exit, closeable, append, accept:mediaTypes, staging }: {
  staging:boolean;append:(files:File[],context:Extend)=>void;accept:string
  l:Words, clip:OpenClip, dirty:{current:boolean}, exit:(close?:boolean)=>void, closeable:boolean
}) {
  const { info }=clip
  const recordText=clip.recordText
  const [audition,auditionPlan]=useState<MixHistory|null>(null)
  const [h, setHistory]=useState(()=>{
    if (clip.assembly) return clip.assembly.history
    if (clip.saved) return clip.saved.history
    if (clip.take) return recordedHistory(Math.round(info.duration*1000), clip.take, info.pauses, recordText("prep"))
    return init(Math.round(info.duration*1000),clip.platform)
  })
  const [review,setReview]=useState(!!clip.take)
  const [copy,setCopy]=useState<PostDraft|null>(null)
  const lastSaved=useRef<MixRecent|undefined>(clip.saved)
  const saving=useRef<{ controller:AbortController, done:Promise<boolean> }|null>(null)
  useLayoutEffect(()=>()=>saving.current?.controller.abort(),[])
  const [marker, mark]=useState(clip.assembly?.marker ?? clip.saved?.marker ?? Math.floor(h.sourceDurationMs*.75))
  const [draft,setDraft]=useState<PendingCaption|null>(null)
  const [savedView,setSavedView]=useState({history:clip.assembly?null:h,marker,platform:clip.platform})
  const [timelineView,setTimelineView]=useState<"edit"|"history">("edit")
  const browsing=timelineView==="history"
  const browse=(on:boolean)=>setTimelineView(on?"history":"edit")
  const historyButton=useRef<HTMLButtonElement>(null)
  function closeHistory(next?:MixHistory){
    if(next)change(next,l("mix.workbench.restore"))
    browse(false)
    requestAnimationFrame(()=>historyButton.current?.focus({preventScroll:true}))
  }
  const [exportPanel,setExportPanel]=useState<"unopened"|"mounted">("unopened")
  const exportOpened=exportPanel==="mounted"
  const [time, setTime]=useState(0)
  const [platform, setPlatform]=useState(clip.platform)
  const [playback, setPlayback] = useState<"paused" | "playing">("paused")
  const playing = playback === "playing"
  const play = useCallback((on: boolean) => setPlayback(on ? "playing" : "paused"), [])
  const [access, setAccess] = useState<"open" | "locked">("open")
  const locked = access === "locked"
  const lock = useCallback((on: boolean) => setAccess(on ? "locked" : "open"), [])
  const appendInput=useRef<HTMLInputElement>(null)
  const visible=useContext(CreativeVisible)&&!staging
  const dock=useContext(StudioCreativeDock)
  useLayoutEffect(()=>{if(!visible)play(false)},[visible])
  const [notice, setNotice]=useState<{text:string;error?:boolean;platform?:MixPlatform;saved?:boolean}>({text:clip.take ? recordText(clip.take.status) +
    (clip.take.approximate ? " · "+recordText("approx") : "") : ""})
  const message=notice.text
  function reportProblem(text:string){setNotice({text,error:true})}
  function say(text:string,platform?:MixPlatform){setNotice({text,platform})}
  const [proposals, highlight]=useState<Proposal[]>([])
  const [shift, setShift]=useState<number|null>(null)
  const [compare, setCompare]=useState(!!clip.take)
  const tabs={layers:l("mix.layers.stack"),agent:l("mix.workbench.agent"), edit:l("mix.workbench.cut"), frame:l("mix.workbench.frame"), text:l("mix.workbench.text"), sound:l("mix.workbench.sound"), export:l("mix.workbench.export")}
  const project=useContext(MixProject)
  const choice=useMixChoice()
  const [room,setRoom]=useState<"narrow"|"wide">("narrow")
  const wide=room==="wide"
  useEffect(()=>{
    if(project || typeof window.matchMedia!=="function")return
    const media=window.matchMedia("(min-width:1200px)")
    const update=()=>setRoom(media.matches?"wide":"narrow")
    update()
    media.addEventListener("change",update)
    return ()=>media.removeEventListener("change",update)
  },[project])
  const [tab, show]=useState<keyof typeof tabs>(clip.take ? "text" : project ? "edit" : "agent")
  const proof=tab==="agent"&&audition&&audition.past.includes(h.present)?audition.present:null
  const controls=wide && !project ? (window as Window & {codevalancheDesktop?:{windowControls?:{mixPost?:unknown,mixPostCancel?:unknown}}}).codevalancheDesktop?.windowControls : undefined
  const side=wide && !project && tab==="edit" && (!!choice || !!(controls?.mixPost && controls.mixPostCancel))
  const options=useRef<HTMLDivElement>(null)
  const desk=useRef<HTMLDivElement>(null)
  function revealExport(){
    const node=options.current?.querySelector<HTMLElement>("[data-mix-export]")
    if(!node)return
    node.focus({preventScroll:true})
    node.scrollIntoView({block:"nearest"})
  }
  useEffect(()=>{if(tab==="export")revealExport()},[tab])
  useEffect(()=>{ desk.current?.focus({preventScroll:true}) },[review])
  useEffect(()=>{ if(options.current)options.current.scrollTop=0 },[tab,message])
  const m=h.present, at=locate(m,time), part=at.segment, total=duration(m)
  // Reopen in the editor at the saved format. Back can show the result without
  // rebuilding the recording or losing access to Redo after undoing preparation.
  const savedDemo = !!clip.saved && !!(clip.saved.history.present.demo || m.demo)
  const canReview = !!clip.take || savedDemo
  const original = savedDemo && !clip.take && <div className="cvcut-panel">
    <a href={clip.url} data-testid="record-source" download={clip.file.name}>
      <Glyph name="save"/>{recordText("source")}
    </a>
  </div>
  const protectedTime=localTime(m,marker)===null?m.segments[0].startMs:marker
  const current=m.variants.find(v=>v.platform===platform)??m.variants[0]
  // Undo can return to the saved frame with an entirely new Redo branch.
  // A round trip through an unchanged history still counts as clean.
  const saved=savedView.history
  const dirtyView=saved?.present!==m||savedView.marker!==protectedTime||savedView.platform!==current.platform||
    saved.past.length!==h.past.length||saved.future.length!==h.future.length||
    saved.future.some((frame,index)=>frame!==h.future[index])
  const cropped=info.width*(current.platform==="youtube"?9:16)!==info.height*(current.platform==="youtube"?16:9)
  const preview=shift===null?current:{...current,position:shift}
  const variants=compare&&m.variants.length>1?m.variants.map(v=>v===current?preview:v):[preview]
  const sizing=current.platform==="youtube"?16/9:9/16
  const factor=info.width/info.height/sizing
  const directPan=project?.register&&tab==="frame"&&!m.demo&&cropped&&current.mode==="fill"&&!locked
  const thumb=directPan?info.thumbnails.reduce<typeof info.thumbnails[number]|undefined>((a,b)=>
    a&&Math.abs(a.time*1000-at.sourceMs)<Math.abs(b.time*1000-at.sourceMs)?a:b,undefined):undefined
  const canSplit=at.sourceMs>=part.startMs+34 && at.sourceMs<=part.endMs-34
  function seek(t:number){play(false);setTime(Math.max(0,Math.min(t,total)))}
  function revealDraft(){
    if(!draft)return false
    play(false);show("text");setShift(null);say("")
    requestAnimationFrame(()=>{
      const body=options.current?.querySelector<HTMLDetailsElement>(".cvcut-caption-fields")
      if(!body)return
      body.open=true
      const field=body.querySelector<HTMLElement>('[aria-invalid=true], textarea')
      field?.focus({preventScroll:true})
      body.querySelector(".cvcut-fields")?.scrollIntoView({block:"nearest"})
    })
    return true
  }
  function select(key:keyof typeof tabs){
    if(key==="export"){
      if(revealDraft())return
      setExportPanel("mounted")
    }
    play(false);show(key);setShift(null);say("")
  }
  function change(next:MixHistory,label:string,scope?:MixPlatform) {
    if(locked || next===h)return
    if(!h.past.includes(next.present)&&!h.future.includes(next.present))inherit(m,next.present)
    play(false);setShift(null);setHistory(next);setCopy(null)
    const source=at.sourceMs
    setTime(localTime(next.present,source)??Math.min(time,duration(next.present)-1))
    if(!next.present.variants.some(v=>v.platform===current.platform))setPlatform(next.present.variants[0].platform)
    dirty.current=true
    say(label,scope)
  }
  function edit(op:Operation,label:string) {
    if(locked || (draft && op.type!=="captions" && revealDraft()))return
    try {
      change(apply(h,[op],label),label,op.type==="variant"?op.variant.platform:undefined)
      if(op.type==="captions")setDraft(null)
    }
    catch { reportProblem(l("mix.workbench.invalidEdit")) }
  }
  function deleteSentence(phrase:Caption) {
    if(locked||revealDraft())return
    try {
      const label=recordText("cutPhrase")
      const next=removePhrase(h,phrase,label)
      change(next,label)
      setTime(Math.min(phrase.startMs,duration(next.present)-1))
    } catch { reportProblem(recordText("cutError")) }
  }
  function accept(list:Proposal[]) {
    if(locked||revealDraft())return
    try {
      const result=applyProposals(h,list)
      const after=result.history.present
      const changes=[
        duration(m)>duration(after)?l("mix.workbench.removedPrefix")+clock(duration(m)-duration(after)):"",
        after.variants!==m.variants?l("mix.workbench.updatedFormat"):"",
        after.sound!==m.sound?l("mix.workbench.adjustedSound"):"",
        after.segments!==m.segments&&duration(m)===duration(after)?l("mix.workbench.reordered"):""
      ].filter(Boolean)
      const msg=(changes.join(" · ") || l("mix.workbench.noChanges"))+
        (result.skipped?l("mix.workbench.skippedPrefix")+result.skipped:"")
      change(result.history,msg);say(msg)
      if(result.history.present.variants.length>m.variants.length)setCompare(true)
      if(result.history.present!==m)return result.history.present
    } catch {reportProblem(l("mix.workbench.outdatedPlan"))}
  }
  function frame(v:MixVariant){edit({type:"variant",variant:v},l("mix.workbench.framing")+" · "+names[v.platform])}
  function choose(p:MixPlatform){
    if(locked||p===current.platform)return
    if(!m.variants.some(v=>v.platform===p)){
      if(revealDraft())return
      frame(defaultVariant(p));setCompare(true)
    }
    else if(notice.platform && notice.platform!==p)say("")
    if(notice.saved)say("")
    setPlatform(p);setShift(null)
  }
  function finishPosition(value:number){
    setShift(null)
    if(value!==current.position) frame({...current,position:value})
  }
  function move(id:string,toIndex:number){
    const item=m.segments.find(s=>s.id===id)
    if(!item||m.segments[toIndex]?.id===id)return
    edit({type:"move",id,toIndex},l("mix.workbench.sectionMoved"))
  }
  function step(back:boolean) {
    if(locked||revealDraft())return
    change(back?undo(h):redo(h),(back?l("mix.workbench.undone"):l("mix.workbench.redone"))+" · "+((back?h.pastLabels:h.futureLabels).at(-1)??""))
  }
  const wordless=!!draft&&!draft.current&&!draft.text.trim()
  // Leaving saves the caption being written as well. Null: it is not ready to be saved.
  function withDraft(){
    // The recording result is outside the editing desk. Escape, page changes
    // and native quit can all happen without blurring the title or the post.
    if(copy&&m.demo){
      const next=apply(h,[postEdit(m.demo,copy.title,copy.post)],copy.label)
      inherit(m,next.present)
      return next
    }
    if(!draft)return h
    const cue=finishedCaption(draft)
    // A new caption without words has nothing to lose, so it holds nobody back.
    if(!cue)return wordless?h:null
    try{
      const captions=[...(m.captions??[]).filter(c=>c!==draft.current),cue]
      const next=apply(h,[{type:"captions",captions}],l(draft.current?"mix.captions.edit":"mix.captions.add"))
      if(next!==h)inherit(m,next.present)
      return next
    }catch{return null}
  }
  function goOut(close?:boolean){
    if(!withDraft()&&revealDraft())return
    play(false);exit(close)
  }
  function edited(history=h){
    const data={file:clip.file,history,marker:protectedTime,activePlatform:current.platform}
    const prev=lastSaved.current
    return prev?{...data,id:prev.id,revision:prev.revision,name:prev.name}:data
  }
  // Leaving has no later moment to choose. A project that moved on elsewhere keeps its version, and this state goes beside it.
  async function saveLeaving(history:MixHistory,signal?:AbortSignal){
    try{return await clip.store.save(edited(history),signal)}
    catch(e){
      if(e instanceof Error&&e.message==="mix_project_conflict")
        return clip.store.save({file:clip.file,history,marker:protectedTime,activePlatform:current.platform,name:lastSaved.current?.name},signal)
      throw e
    }
  }
  useLayoutEffect(()=>{
    const save=()=>saveLeaving(trackTools.withTitle(withDraft()??h))
    clip.keep.current=Object.assign(save,{
      // Escape, replacement and the pane's close button all enter through Editor.
      // An unfinished cue must keep its owner mounted, just like native quit.
      hold:()=>{
        if(!draft||withDraft())return false
        dock?.show()
        dock?.settle(false)
        return revealDraft()
      }
    })
  })
  function save() {
    if(locked || proof || saving.current || revealDraft()) return
    return write(h)
  }
  function write(history:MixHistory,put=(signal:AbortSignal)=>clip.store.save(edited(history),signal)) {
    const task=new AbortController()
    const done=Promise.resolve().then(()=>persist(history,task,put))
    saving.current={controller:task,done}
    setPlayback("paused");setAccess("locked");say(l("mix.workbench.saving"))
    return done
  }
  async function persist(history:MixHistory,task:AbortController,put:(signal:AbortSignal)=>ReturnType<typeof clip.store.save>) {
    try{
      const saved=await put(task.signal)
      task.signal.throwIfAborted()
      lastSaved.current=saved
      flushSync(()=>{
        if(history!==h){setHistory(history);setDraft(null);setCopy(null)}
        setSavedView({history,marker:protectedTime,platform:current.platform})
        clip.sourceRequested()
        setNotice({text:[l("mix.workbench.projectSaved"),localId(saved.id)&&l("mix.layers.local")].filter(Boolean).join(" · "),saved:true})
      })
      return !dirty.current
    }catch(error){
      if(!task.signal.aborted) reportProblem(error instanceof Error && error.message==="mix_project_conflict" ?
        l("mix.workbench.saveConflict") : l("mix.workbench.saveFailed"))
      return false
    }finally{
      if(!task.signal.aborted){saving.current=null;setAccess("open")}
    }
  }
  function split(){
    if(!canSplit||locked||m.segments.length>=256)return
    edit({type:"split",id:part.id,atMs:at.sourceMs},l("mix.workbench.split"))
    if(!draft)desk.current?.querySelector<HTMLInputElement>('[data-testid=clip-time]')?.focus({preventScroll:true})
  }
  function trim(startMs:number,endMs:number){
    if(locked||endMs-startMs<34)return
    edit({type:"trim",id:part.id,startMs,endMs},l(startMs===part.startMs?"mix.workbench.endTrimmed":"mix.workbench.startTrimmed"))
  }
  const trackTools=useLayerTools({h,time,l,disabled:locked||browsing,seek,change,busy:busy=>{play(false);lock(busy)},
    ready:()=>!revealDraft(),select:()=>{select("layers");setCompare(false)}})
  const unsaved=dirtyView||(!!draft&&!wordless)||!!copy||trackTools.pendingTitle
  useLayoutEffect(()=>{dirty.current=unsaved},[dirty,unsaved])
  const onQuit=useRef<() => Promise<boolean>>(async()=>false)
  const working=useRef(false)
  useLayoutEffect(()=>{
    onQuit.current=async()=>{
      if(saving.current)return saving.current.done
      // Back or Close is already writing this montage.
      if(clip.departing.current)return clip.departing.current.then(()=>true,()=>false)
      // An export under way is work too, even when the montage itself is safe.
      const clean=!unsaved&&(!clip.take||lastSaved.current)
      working.current=locked||!clean&&(staging||!!desk.current?.closest("[inert]"))
      if(working.current)return false
      if(clean)return true
      const next=withDraft()
      if(!next){revealDraft();return false}
      const last=trackTools.withTitle(next)
      return write(last,signal=>saveLeaving(last,signal))
    }
  })
  // The app stays open: bring the editor, which shows what stopped it, in front of any board.
  const onRefused=useRef(()=>{})
  useLayoutEffect(()=>{onRefused.current=()=>{
    dock?.show()
    closeCodevalancheStudioHomeBoard()
    if(working.current||saving.current||clip.departing.current)showToast({kind:"notice",message:l("mix.workbench.quitBusy")})
    else if(!withDraft())revealDraft()
  }})
  useLayoutEffect(()=>registerVideoQuit(()=>{
    // Commit blur-only fields on the desk before taking the snapshot.
    const field=document.activeElement
    if(field instanceof HTMLElement&&desk.current?.contains(field))flushSync(()=>field.blur())
    return onQuit.current()
  },()=>onRefused.current()),[])
  const latestSave=useRef(save)
  useLayoutEffect(()=>{latestSave.current=save})
  function onKeyDown(e:KeyboardEvent<HTMLDivElement>) {
    const target=e.target
    if(browsing){
      if(e.key==="Escape"&&!e.nativeEvent.isComposing){e.preventDefault();e.stopPropagation();closeHistory()}
      if((e.ctrlKey||e.metaKey)&&["s","z","y"].includes(e.key.toLowerCase()))e.preventDefault()
      return
    }
    if(e.defaultPrevented || e.nativeEvent.isComposing || e.altKey)return
    if((e.ctrlKey||e.metaKey)&&!e.shiftKey&&e.key.toLowerCase()==="s"){
      e.preventDefault();e.stopPropagation()
      if(!locked&&!e.repeat){
        if(target instanceof HTMLInputElement&&target.closest(".mix-inspector")){
          target.blur()
          requestAnimationFrame(()=>{if(desk.current)void latestSave.current()})
        }else void save()
      }
      return
    }
    if(locked || !(target instanceof HTMLElement) ||
      !e.currentTarget.contains(target) || target.isContentEditable || target.closest("textarea,input:not([type=range]),[role=combobox]"))return
    if(tab==="layers"&&trackTools.active&&!e.ctrlKey&&!e.metaKey&&!e.repeat&&e.key.toLowerCase()==="s"){
      e.preventDefault();e.stopPropagation();trackTools.split();return
    }
    if(project&&tab==="edit"&&!e.ctrlKey&&!e.metaKey&&!e.shiftKey&&!e.repeat&&!draft&&
       !target.closest("[role=slider]")&&["s","i","o"].includes(e.key.toLowerCase())){
      e.preventDefault();e.stopPropagation()
      if(e.key.toLowerCase()==="s")split()
      else if(canSplit&&e.key.toLowerCase()==="i")trim(at.sourceMs,part.endMs)
      else if(canSplit)trim(part.startMs,at.sourceMs)
      return
    }
    if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==="z"){e.preventDefault();e.stopPropagation();step(!e.shiftKey)}
    else if(e.ctrlKey&&!e.metaKey&&!e.shiftKey&&e.key.toLowerCase()==="y"){e.preventDefault();e.stopPropagation();step(false)}
    else if(e.code==="Space"&&!target.closest("button,a,input,summary")){e.preventDefault();if(!e.repeat)play(!playing)}
  }
  if (canReview && review) return <ResultView clip={clip} history={h} l={l}
    edit={()=>setReview(false)} exit={()=>exit(closeable)} change={next=>change(next,"")}
    copyPanel={<>{original}{m.demo && <PostPanel clip={clip} montage={m} edit={edit} l={l} draft={copy} update={setCopy} saving={locked}/>}</>}/>
  return <div className="cvcut-desk" data-mode={tab} data-pro={!!project?.register} data-history={browsing} data-capturing={locked} ref={desk} tabIndex={-1} onKeyDown={onKeyDown}>
    <header className="cvcut-bar">
      <Button variant="native" size="unstyled" disabled={locked} data-testid="clip-back" aria-label={l("mix.workbench.back")} onClick={()=>{if(!canReview)goOut();else{play(false);if(!revealDraft())setReview(true)}}}><Glyph name="left" turns/></Button>
      <strong className="cvcut-brand"><Glyph name="film"/>{l("mix.name")}</strong>
      {h.past.length+h.future.length>0?<Button variant="native" size="unstyled" type="button" ref={historyButton} className="cvcut-history-button"
        aria-label={l("mix.workbench.history")+" · "+clip.file.name} title={l("mix.workbench.history")+" · "+clip.file.name}
        data-testid="clip-history" disabled={locked} onClick={()=>{
          if(revealDraft())return
          play(false);setShift(null);browse(true)
        }}><Clock size="md"/><span>{clip.file.name}</span></Button>:
        <span className="cvcut-file" title={clip.file.name}>{clip.file.name}</span>}
      <span className="cvcut-grow"/>
      <Button variant="native" size="unstyled" disabled={locked||!h.past.length} data-testid="clip-undo" title={[recordText("undo"),h.pastLabels.at(-1)].filter(Boolean).join(" · ")} aria-label={recordText("undo")} onClick={()=>step(true)}><Glyph name="undo"/></Button>
      <Button variant="native" size="unstyled" disabled={locked||!h.future.length} data-testid="clip-redo" title={[recordText("redo"),h.futureLabels.at(-1)].filter(Boolean).join(" · ")} aria-label={recordText("redo")} onClick={()=>step(false)}><Glyph name="redo"/></Button>
      <Button variant="native" size="unstyled" data-testid="clip-save" aria-disabled={!!proof||locked} data-unsaved={unsaved} title={[l("mix.workbench.save"),mixKeys.save].join(" · ")} disabled={locked||!!proof} onClick={()=>void save()}><Glyph name="project"/>{l("mix.workbench.save")}</Button>
      <Button variant="native" size="unstyled" className="primary" data-testid="clip-export" aria-expanded={tab==="export"} disabled={locked||!!proof}
        onClick={()=>tab==="export"?revealExport():select("export")}>{tabs.export}<Glyph name="right" turns/></Button>
      {closeable && <Button variant="native" size="unstyled" aria-label={l("mix.editor.close")} onClick={()=>goOut(true)} disabled={locked}><Glyph name="close"/></Button>}
    </header>
    {browsing&&<MixHistoryBrowser l={l} history={h} platform={current.platform} sourceTime={at.sourceMs} url={clip.url} close={closeHistory}/>}
    <div className="cvcut-body" data-assist={side}>
      <div className="cvcut-view">
        <div className="cvcut-row cvcut-versions">
          {platforms.map(p=>{
            const added=m.variants.some(v=>v.platform===p)
            const details=names[p]+" · "+ratio(p)+" · "+(p==="youtube"?"1920 × 1080":"1080 × 1920")
            return <Button variant="native" size="unstyled" key={p} data-testid={"clip-add-"+p} className="cvcut-target" title={details} aria-label={(added?"":"+ ")+details} disabled={locked} aria-pressed={current.platform===p} onClick={()=>choose(p)}>
              <PlatformMark platform={p}/><bdi>{names[p]}</bdi><small dir="ltr">{ratio(p)}</small>
              {!added&&<Glyph name="add"/>}</Button>
          })}
          <span className="cvcut-grow"/>
          {m.variants.length>1&&<Button variant="native" size="unstyled" aria-pressed={compare} disabled={locked} onClick={()=>setCompare(!compare)}>{l("mix.result.compare")}</Button>}
        </div>
        <Monitor l={l} file={clip.file} url={clip.url} m={proof??m} current={current} variants={variants} time={time}
          display={proof?layers(proof):trackTools.stack} reference={proof?layers(m):undefined}
          pan={tab==="layers"&&trackTools.active&&!["audio","level","effect"].includes(trackTools.active.kind)&&variants.length===1&&!trackTools.active.hidden?
            {factor:1,update:()=>{},commit:()=>{},layer:trackTools.active,place:trackTools.update,reset:trackTools.reset}:directPan&&variants.length===1?{factor,update:setShift,commit:finishPosition}:undefined}
          seek={setTime} playing={playing} play={play} disabled={locked} choose={choose}/>
      </div>
      <aside className="cvcut-tools">
        <nav>{(["agent","edit","layers","frame","text","sound"] as const).filter(key=>!project?.register||key!=="agent").map(key=><Button variant="native" size="unstyled" key={key} data-testid={"clip-tab-"+key}
          aria-pressed={tab===key} data-caption-draft={key==="text"&&!!draft} disabled={locked} onClick={()=>select(key)} title={tabs[key]} aria-label={tabs[key]}>
            {project?.register&&(key==="edit"?<Glyph name="film"/>:key==="layers"?<Layers size="md"/>:key==="frame"?<Crop size="md"/>:
              key==="text"?<FileText size="md"/>:<AudioLines size="md"/>)}
            <span>{tabs[key]}</span></Button>)}</nav>
        <div className="cvcut-options" ref={options}>
          {message&&<div data-quiet={!!project?.register&&!notice.saved&&!notice.error&&!clip.take} className="cvcut-notice" role={notice.error?"alert":"status"}>{message}</div>}
          <div data-assistant="" hidden={tab!=="agent"&&!side}>
            <Assistant openBrief={project?.register?()=>select("agent"):undefined} key={h.sourceDurationMs}
              preview={project?.register?auditionPlan:undefined}
              commit={next=>{change(next,l("mix.assistant.applySelected"));auditionPlan(null);select("layers")}} l={l} history={h} info={info} marker={protectedTime}
              mark={()=>{mark(at.sourceMs);dirty.current=true;say("")}} apply={accept} seek={seek} highlight={highlight} disabled={locked||!!draft||browsing||!visible}/>
          </div>
          {tab==="edit"&&project?.register&&<div className="cvcut-inspect">
            <bdi title={l("mix.workbench.source")+" · "+clock(part.startMs)+" – "+clock(part.endMs)} dir="ltr">
              {at.index+1} / {m.segments.length}{"\u3000"}{clock(part.endMs-part.startMs)}
            </bdi>
            <Button variant="native" size="unstyled" data-testid="clip-split" aria-label={l("mix.workbench.splitHere")} aria-keyshortcuts="S"
              title={[l("mix.workbench.splitHere"),mixKeys.split].join(" · ")} onClick={split}
              disabled={locked||!canSplit||m.segments.length>=256}><Glyph name="cut"/><span>{l("mix.workbench.split")}</span></Button>
            <Button variant="native" size="unstyled" disabled={locked||!canSplit} data-testid="clip-in" aria-label={l("mix.workbench.keepFromHere")}
              title={[l("mix.workbench.keepFromHere"),mixKeys.start].join(" · ")} aria-keyshortcuts="I"
              onClick={()=>trim(at.sourceMs,part.endMs)}><SkipBack size="md"/></Button>
            <Button variant="native" size="unstyled" disabled={locked||!canSplit} data-testid="clip-out" aria-label={l("mix.workbench.keepUntilHere")}
              title={[l("mix.workbench.keepUntilHere"),mixKeys.end].join(" · ")} aria-keyshortcuts="O"
              onClick={()=>trim(part.startMs,at.sourceMs)}><SkipForward size="md"/></Button>
            {at.index>1&&<Button variant="native" size="unstyled" disabled={locked} title={l("mix.assistant.moveToStart")}
              aria-label={l("mix.assistant.moveToStart")} onClick={()=>move(part.id,0)}><Glyph name="left"/></Button>}
            {m.segments.length>1&&<Button variant="native" size="unstyled" className="danger" disabled={locked}
              aria-label={l("mix.workbench.deleteSection")} title={l("mix.workbench.deleteSection")}
              onClick={()=>edit({type:"remove",id:part.id},l("mix.workbench.deletedSection"))}><Trash2 size="md"/></Button>}
          </div>}
          {tab==="edit"&&!project?.register&&<section className="cvcut-panel">
            <h3><Glyph name="cut"/>{l("mix.workbench.section")} {at.index+1} / {m.segments.length}</h3>
            <small>{l("mix.workbench.source")} · <bdi dir="ltr">{clock(part.startMs)} – {clock(part.endMs)}</bdi></small>
            {!project?.register&&<p>{l("mix.workbench.cutHint")}</p>}
            <div className="cvcut-trims">
            <Button variant="native" size="unstyled" data-testid="clip-split" className="primary" disabled={locked||!canSplit||m.segments.length>=256}
              onClick={split}><Glyph name="cut"/>{l("mix.workbench.splitHere")} · {clock(time)}</Button>
            <Button variant="native" size="unstyled" disabled={locked||!canSplit} onClick={()=>edit({type:"trim",id:part.id,startMs:at.sourceMs,endMs:part.endMs},l("mix.workbench.startTrimmed"))}>{l("mix.workbench.keepFromHere")}</Button>
            <Button variant="native" size="unstyled" disabled={locked||!canSplit} onClick={()=>edit({type:"trim",id:part.id,startMs:part.startMs,endMs:at.sourceMs},l("mix.workbench.endTrimmed"))}>{l("mix.workbench.keepUntilHere")}</Button>
            </div>
            {m.segments.length>1&&<div className="cvcut-trims">
            {at.index>1&&<Button variant="native" size="unstyled" disabled={locked} onClick={()=>move(part.id,0)}>{l("mix.assistant.moveToStart")}</Button>}
            <Button variant="native" size="unstyled" className="danger" disabled={locked||m.segments.length<2} onClick={()=>edit({type:"remove",id:part.id},l("mix.workbench.deletedSection"))}>{l("mix.workbench.deleteSection")}</Button>
            </div>}
          </section>}
          {tab==="frame"&&<section className="cvcut-panel">
            <h3><PlatformMark platform={current.platform}/>{names[current.platform]} · <bdi>{ratio(current.platform)}</bdi></h3>
            <div className="cvcut-framing">
            <Button variant="native" size="unstyled" aria-pressed={current.mode==="fit"} disabled={locked} data-testid="clip-fit" onClick={()=>{if(current.mode!=="fit")frame({...current,mode:"fit"})}}>{l("mix.workbench.fit")}</Button>
            <Button variant="native" size="unstyled" aria-pressed={current.mode==="fill"} disabled={locked} data-testid="clip-fill" onClick={()=>{if(current.mode!=="fill")frame({...current,mode:"fill"})}}>{l("mix.workbench.fill")}</Button></div>
            {thumb&&<div className="cvcut-crop-source" data-testid="clip-crop-footprint" aria-hidden="true"
              ref={measure({"--shape":info.width+"/"+info.height,"--widest":160*info.width/info.height+"px"})}>
              <img src={thumb.url} alt=""/>
              <i ref={measure(factor>1?{"--w":100/factor+"%","--h":"100%","--x":(1-1/factor)*100*preview.position+"%","--y":"0%"}:
                {"--w":"100%","--h":factor*100+"%","--x":"0%","--y":(1-factor)*100*preview.position+"%"})}/>
            </div>}
            <small>{l("mix.workbench.formatHint")}</small>
            {current.mode==="fill"&&cropped&&<>
              <label>{info.width/info.height>(current.platform==="youtube"?16/9:9/16)?l("mix.workbench.horizontal"):l("mix.workbench.vertical")} · {Math.round(preview.position*100)}%
                <Range min={0} max={100} data-testid="clip-position" dir="ltr" disabled={locked} aria-valuetext={Math.round(preview.position*100)+"%"} value={Math.round(preview.position*100)}
                  onPointerCancel={()=>setShift(null)} onChange={e=>setShift(+e.target.value/100)} onPointerUp={e=>finishPosition(+e.currentTarget.value/100)}
                  onKeyUp={e=>finishPosition(+e.currentTarget.value/100)} onBlur={e=>finishPosition(+e.currentTarget.value/100)}/>
              </label>
              <Button variant="native" size="unstyled" disabled={locked||preview.position===.5} onClick={()=>finishPosition(.5)}>{l("mix.workbench.center")}</Button>
            </>}
          </section>}
          {tab==="layers"&&<>
            <AgentDecision l={l} history={h} disabled={locked||!!draft||browsing||trackTools.pendingTitle} commit={change}/>
            <OriginalFiles file={clip.file} montage={m} time={time} seek={seek} disabled={locked||!visible||browsing||playing} l={l}
              shift={(bounds,frames)=>{
                if(locked||revealDraft())return
                const label=l("mix.layers.offset")+" · "+(frames>0?"+":"")+frames
                try{change(slip(h,bounds,frames,label),label);seek(time)}
                catch{reportProblem(l("mix.workbench.invalidEdit"))}
              }}/>
          </>}
          <Director visible={tab==="layers"} h={h} index={at.index} l={l} seek={seek} change={change}
            disabled={locked||!visible||browsing||playing||!!draft||trackTools.pendingTitle}/>
          {tab==="layers"&&<LayerPanel tools={trackTools}/>}
          {tab==="text"&&<Captions draft={draft} update={next=>{setDraft(next);say("")}} l={l} r={recordText} remove={deleteSentence} m={m} time={time} seek={seek} edit={edit} disabled={locked}/>}
          {tab==="sound"&&<Track l={l} file={clip.file} m={m} edit={edit} disabled={locked}/>}
          {exportOpened&&<div hidden={tab!=="export"} data-mix-export="" role="region" aria-label={tabs.export} tabIndex={-1}>
            <ExportPanel visible={tab==="export"} key={h.revision+current.platform} clip={clip} l={l} m={m} v={current} lock={value=>{play(false);lock(value)}}/>
          </div>}
          {tab==="export"&&original}
        </div>
      </aside>
    </div>
    <Input variant="bare" type="file" multiple hidden ref={appendInput} accept={mediaTypes} data-testid="clip-append-input" onChange={e=>{
      const files=Array.from(e.currentTarget.files??[])
      e.currentTarget.value=""
      if(files.length+m.segments.length>256){reportProblem(l("mix.pieces.files")+" · "+(files.length+m.segments.length)+" / 256");return}
      if(files.length&&!locked&&!revealDraft())append(files,{history:h,platform:current.platform,marker:protectedTime})
    }}/>
    <Timeline tools={proof?{...trackTools,stack:layers(proof),disabled:true}:trackTools} editingLayers={tab==="layers"} base={()=>select("edit")} pro={!!project?.register} trim={trim} textAt={t=>{seek(t);select("text")}} append={clip.take||m.demo||info.audio==="unknown"?undefined:()=>{
      if(!locked&&!revealDraft()){play(false);appendInput.current?.click()}
    }} l={l} m={m} time={time} info={info} seek={seek} move={move} marker={protectedTime} highlights={proposals} disabled={locked}/>
  </div>
}
