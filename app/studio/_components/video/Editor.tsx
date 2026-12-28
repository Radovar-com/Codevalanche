"use client"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { fileLimit, imageFormats, mixName, movieFormat, productName } from "../../../../lib/contracts/mix/names.ts"
import { MixError } from "../../../../lib/desktop/video/error.ts"
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { StudioCreativeDock, useCreativeTarget } from "../studioCreativeDock"
import { createPortal } from "react-dom"
import { registerStudioMixProtection } from "../codevalancheStudioMixProtection.ts"
import { analyze, ClipMediaError, type ClipAnalysis } from "./media/analyze.ts"
import { mp4Only, supportedInputs } from "./media/inputFormats.ts"
import { type MixPlatform } from "../../../../lib/desktop/video/model.ts"
import { maxSourceBytes } from "../../../../lib/desktop/video/renderPlan.ts"
import type { MixLibrary, MixProjectV2 } from "./storage.ts"
import { rememberPictures, shelveVideo, videoLibrary } from "./videoShelf.ts"
import type { StudioVideoStart } from "../codevalancheStudioVideoOpen.ts"
import { RecentProjects } from "./RecentProjects.tsx"
import { MixChoice, MixProject, type MixProjectPort } from "./modelChoice.ts"
import { Glyph, inUnit, Presets, words } from "./ui.tsx"
import { MixAssembly, type MixSelection } from "./MixAssembly.tsx"
import { still, type Extend } from "./media/join.ts"
import { maxSegments } from "../../../../lib/desktop/video/timeline.ts"
import { Workbench } from "./Workbench.tsx"
import { asTranscript, type DemoTake } from "../../../../lib/desktop/video/demo.ts"
import { DiscardQuestion } from "./DiscardQuestion.tsx"
import { offerDeparted, saveDeparted } from "./departure.ts"
import { RecordApp } from "./RecordApp.tsx"
import { recordWords, type RecordWords } from "./recordWords.ts"
import { transcribeRecording } from "./media/whisper.ts"
import { exposeCaptureTarget } from "./clicks.ts"
import type { DemoClick } from "../../../../lib/desktop/video/demoMotion.ts"
import { AudioDesk } from "./audio/AudioDesk.tsx"
import "./editor.css"

export type OpenClip = {
  assembly?:{history:Extend["history"];marker?:number}
  file: File, url: string, info: ClipAnalysis, platform: MixPlatform
  store: MixLibrary
  // The open montage leaves its save here, for a page change that asks nothing.
  keep: { current: ((() => Promise<unknown>) & { hold?: () => boolean }) | null }
  departing: { current: Promise<unknown> | null }
  saved?: MixProjectV2
  sourceRequested: () => void
  recordText: RecordWords
  take?: DemoTake
}
type MixCapture = { file: File, microphone: boolean, clicks: DemoClick[], title: string }
type EditorProps = { project?:MixProjectPort, initialRecording?: MixCapture, locale: string, scope: string, onClose?: () => void,
  /** What another screen asked this editor to open. `onStarted` says the editor took it. */
  start?: StudioVideoStart | null, onStarted?: () => void,
  modelChoice?: import("../../../../lib/ai/codevalancheProviderContracts").CodevalancheRunModelChoice | null,
  examples?: { label: string, load: () => File }[] }

export default function VideoEditor({ project, locale, scope, onClose, examples, initialRecording, modelChoice, start, onStarted }: EditorProps) {
  const store = useMemo(() => videoLibrary(scope),[scope])
  const l = words(locale)
  const translate = recordWords(locale)
  const [recorder, setRecorder] = useState<"idle" | "recording">("idle")
  const recording = recorder === "recording"
  const setRecording = useCallback((on: boolean) => setRecorder(on ? "recording" : "idle"), [])
  const [speech, setSpeech] = useState<"idle" | "transcribing">("idle")
  const transcribing = speech === "transcribing"
  const [rescue, setRescue] = useState("")
  useEffect(() => () => { if (rescue) URL.revokeObjectURL(rescue) }, [rescue])
  const [platform, choose] = useState<MixPlatform>("tiktok")
  const [source, setClip] = useState<Omit<OpenClip,"recordText"> | null>(null)
  const clip = useMemo(() => source && { ...source, recordText:translate }, [source,translate])
  const initial = useRef(initialRecording)
  useEffect(exposeCaptureTarget, [])
  const [sound, setSound] = useState<File|null>(null)
  const editAudio = useRef<HTMLButtonElement>(null)
  const backFromSound = useRef(false)
  const soundPicker = useRef<HTMLInputElement>(null)
  const [opening, setOpening] = useState<"idle" | "opening">("idle")
  const busy = opening === "opening"
  const [notice, setNotice] = useState("")
  const [drop, setDrop] = useState<"away" | "over">("away")
  const over = drop === "over"
  const reading = useRef<AbortController | null>(null)
  const dock = useContext(StudioCreativeDock)
  const pane = useCreativeTarget(dock, "Mix", !!project && !!onClose && !initialRecording, () => leave(true))
  const dialog = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const [fromRecent, setFromRecent] = useState("")
  const retryImport = useRef<HTMLButtonElement>(null)
  useLayoutEffect(()=>{
    // The loading view unmounts both entry points. Return to the one that failed.
    if(!busy&&!sound&&backFromSound.current){
      backFromSound.current=false
      editAudio.current?.focus()
      return
    }
    if(!notice || busy || rescue)return
    if(!fromRecent)retryImport.current?.focus()
  },[notice,busy,rescue,fromRecent,sound])
  const [formats, setFormats] = useState(mp4Only)
  useEffect(() => {
    let active = true
    void supportedInputs().then(value => { if (active) setFormats(value) })
    return () => { active = false }
  }, [])
  const [selection,selectFiles]=useState<MixSelection|null>(null)
  const accept=".mp4,video/mp4,.png,.jpg,.jpeg,.webp"+(formats.mov?",.mov,video/quicktime":"")+(formats.webm?",.webm,video/webm":"")
  function chooseFiles(files:File[],extend?:Extend) {
    if(!files.length||busy||recording)return
    if(!extend&&files.length===1&&!still(files[0])){void open(files[0]);return}
    const full=maxSegments-(extend?.history.present.segments.length??0)
    if(files.length>full){setFromRecent("");setNotice(l("mix.pieces.files")+" · "+files.length+" / "+full);return}
    setNotice("");setFromRecent("")
    selectFiles({files,current:extend&&clip?{...extend,file:clip.file,info:clip.info}:undefined})
  }
  const inputLabel = [movieFormat, formats.mov && "MOV", formats.webm && "WebM", formats.hevc && "HEVC"].filter(Boolean).join(" / ")
  const dirty = useRef(false)
  const keep = useRef<OpenClip["keep"]["current"]>(null)
  const sourcePending = useRef(!!initialRecording)
  const unopened = useRef<File | null>(null)
  const [question, setQuestion] = useState<"none" | "back" | "close">("none")
  const [departure, setDeparture] = useState<"idle" | "saving">("idle")
  const pendingSave = useRef<Promise<unknown> | null>(null)
  const discardTake=translate("recording")+"\n"+l("mix.editor.discardEdits")
  useLayoutEffect(() => registerStudioMixProtection(() => recording ? discardTake
    : sourcePending.current ? l("mix.editor.discardRecording")
    : dirty.current ? l("mix.editor.discardEdits") : null, () => {
    if (recording) {
      (pane ?? dialog.current)?.querySelector<HTMLElement>("[data-testid=record-stop]")?.focus()
      return true
    }
    // A montage saves itself. The sound editor and a recording that has not opened have nowhere to save, so they ask.
    if (keep.current) return keep.current.hold?.() ?? false
    if (!dirty.current && !sourcePending.current) return false
    setQuestion("back")
    dock?.show()
    dock?.settle(false)
    return true
  }), [recording,l,discardTake,pane,dock])
  // Close while the portal is still connected. The native dialog remembers its
  // own opener and skips it if detached, so no delayed focus can override Tab.
  useLayoutEffect(() => {
    const node = dialog.current
    if (!node) return
    node.showModal()
    return () => node.close()
  }, [pane])
  useEffect(() => {
    const protect = (e: BeforeUnloadEvent) => { if (recording || dirty.current || sourcePending.current) { e.preventDefault(); e.returnValue = true } }
    window.addEventListener("beforeunload", protect)
    return () => window.removeEventListener("beforeunload", protect)
  }, [recording])
  useEffect(() => () => reading.current?.abort(), [])
  // A new conversation, a notification or a shortcut can replace the page without asking.
  // Work the person did not choose to discard is saved and waits in the recent projects.
  const parting = useRef(() => {})
  useLayoutEffect(() => {
    parting.current = () => {
      const save = keep.current
      // The page can disappear while Back or Close is still writing. Transfer
      // that write and revoke its authority to close the next editor.
      const pending = pendingSave.current
      pendingSave.current = null
      if (save && (pending || dirty.current || sourcePending.current)) saveDeparted(save, { risk: l("mix.editor.discardEdits"),
        failed: l("mix.workbench.saveFailed"), retry: l("mix.recent.retry") }, pending)
      else if (rescue && unopened.current) offerDeparted(unopened.current, { risk: l("mix.editor.discardRecording"),
        ready: translate("ready"), download: translate("source") })
    }
  })
  useLayoutEffect(() => () => parting.current(), [])
  // The panel leaves the rest of the window usable. A recording cannot survive a page change.
  const taking = recording || transcribing
  useLayoutEffect(() => {
    if (!taking || !pane) return
    const blocked: Element[] = []
    for (let node: Element = pane; node.parentElement && node !== document.body; node = node.parentElement) {
      for (const other of node.parentElement.children) {
        if (other === node || other.hasAttribute("inert")) continue
        other.setAttribute("inert", "")
        blocked.push(other)
      }
    }
    return () => { for (const node of blocked) node.removeAttribute("inert") }
  }, [taking, pane])
  useEffect(() => () => { if (source) URL.revokeObjectURL(source.url) }, [source])
  async function putAway(close: boolean) {
    if (pendingSave.current) return false
    const save = keep.current
    if (!save) { setQuestion(close ? "close" : "back"); return false }
    if (save.hold?.()) return false
    const task = save()
    pendingSave.current = task
    setDeparture("saving")
    try {
      await task
      return pendingSave.current === task
    } catch {
      if (pendingSave.current !== task) return false
      setQuestion(close ? "close" : "back")
      return false
    } finally {
      if (pendingSave.current === task) {
        pendingSave.current = null
        setDeparture("idle")
      }
    }
  }
  async function leave(close = false) {
    if (recording || departure === "saving") return
    if ((dirty.current || sourcePending.current) && !await putAway(close)) return
    depart(close)
  }
  function depart(close = false) {
    setQuestion("none")
    keep.current = null
    reading.current?.abort()
    dirty.current = false
    sourcePending.current = false
    unopened.current = null
    backFromSound.current=!!sound&&!close
    selectFiles(null); setClip(null); setSound(null); setOpening("idle"); setNotice(""); setRescue("")
    dock?.settle(close)
    if (close) onClose?.()
  }
  useEffect(() => {
    const task = window.setTimeout(() => {
      const recording = initial.current
      if (!recording) return
      initial.current = undefined
      void open(recording.file, recording)
    }, 0)
    return () => clearTimeout(task)
  }, [])
  // Pages, a new project or the message box asked for this. What is open is put away first, as when leaving.
  async function begin(next: StudioVideoStart) {
    dock?.show()
    dock?.settle(false)
    if (busy || recording || departure === "saving") return
    if ("projectId" in next && next.projectId === source?.saved?.id) return
    if ((dirty.current || sourcePending.current) && !await putAway(false)) return
    if (source || sound || selection) depart()
    if ("format" in next) choose(next.format)
    else if ("file" in next) chooseFiles([next.file])
    else if ("pick" in next) requestAnimationFrame(() => input.current?.click())
    else await openProject(next.projectId)
  }
  useEffect(() => {
    if (!start) return
    const task = window.setTimeout(() => {
      onStarted?.()
      void begin(start)
    }, 0)
    return () => clearTimeout(task)
  }, [start])
  async function openProject(id:string) {
    if (busy || recording) return
    setFromRecent(id)
    const task = new AbortController()
    reading.current = task
    setOpening("opening");setNotice("")
    try {
      const project=await store.open(id, task.signal)
      task.signal.throwIfAborted()
      await open(project.file,undefined,project)
    } catch {
      if (!task.signal.aborted) setNotice(l("mix.editor.projectFailed"))
    } finally { if (reading.current===task) setOpening("idle") }
  }
  async function open(file: File, capture?: MixCapture, saved?:MixProjectV2) {
    setDrop("away")
    const microphone = capture?.microphone
    if (busy) return
    if(!saved)setFromRecent("")
    if (capture) {
      sourcePending.current = true
      unopened.current = file
      setRescue(URL.createObjectURL(file))
    }
    if (file.size > maxSourceBytes) { setNotice(l("mix.editor.fileTooLarge")); return }
    const task = new AbortController()
    reading.current = task
    setOpening("opening"); setNotice(""); if (!capture) setRescue("")
    try {
      const info = await analyze(file,task.signal, microphone === false)
      let take: DemoTake | undefined
      if (capture) {
        take = { captions:[], approximate:false, status:microphone ? "noWhisper" : "silent" }
        if (!microphone) info.audio = "absent"
        if (microphone) {
          setSpeech("transcribing")
          try {
            const phrases = await transcribeRecording(file, task.signal, locale)
            const result = asTranscript(phrases, Math.round(info.duration * 1000))
            take = { ...result, status:result.captions.length ? "ready" : "noSpeech" }
          } catch {
            task.signal.throwIfAborted()
          } finally {
            if (reading.current === task) setSpeech("idle")
          }
        }
        const title = Array.from(capture.title.replace(/[\p{Cc}\p{Cs}]/gu, " ").trim()).slice(0, 60).join("")
        const end=Math.round(info.duration*1000)
        const clicks=capture.clicks.filter(c=>c.timeMs<=end).map(({path,...point})=>{
          const valid=path?.filter(move=>point.timeMs+move.dt<=end)
          return valid?.length ? {...point,path:valid} : point
        })
        take.demo = { title, clicks, zoom:true }
      }
      task.signal.throwIfAborted()
      if (saved && Math.round(info.duration * 1000)!==saved.durationMs) throw new MixError("project_duration")
      if (!task.signal.aborted) {
        rememberPictures(file, info.thumbnails)
        if (saved) void shelveVideo(scope, saved)
        sourcePending.current = !!take
        setRescue("")
        setClip({ file, url: URL.createObjectURL(file), info, platform:saved?.activePlatform ?? (take ? "youtube" : platform), store, keep, departing:pendingSave, saved,
          take,
          sourceRequested: () => { sourcePending.current = false } })
      }
    } catch (e) {
      if (!task.signal.aborted) setNotice(e instanceof ClipMediaError && e.code === "duration"
        ? l("mix.editor.tooLong")
        : l("mix.editor.invalidVideo"))
    } finally { if (reading.current === task) setOpening("idle") }
  }
  const header = pane&&!sound ? null : <header className="cvcut-bar">
    <strong className="cvcut-brand"><Glyph name="film"/>{productName} <b>{l("mix.name")}</b></strong>
    <span className="cvcut-grow"/>
    <small>{l("mix.editor.localWorkspace")}</small>
    {onClose && !pane && <Button variant="native" size="unstyled" disabled={recording} aria-label={l("mix.editor.close")} onClick={()=>leave(true)}><Glyph name="close"/></Button>}
  </header>
  const asking = question !== "none" && <DiscardQuestion text={l(sourcePending.current ? "mix.editor.discardRecording" : "mix.editor.discardEdits")}
    stay={l("mix.recent.cancel")} discard={l("mix.editor.discard")}
    onStay={()=>{setQuestion("none");dock?.settle(false)}} onDiscard={()=>depart(question==="close")}/>
  const content = sound ? <>{header}{asking}<AudioDesk l={l} file={sound} dirty={dirty} onBack={()=>leave()}/></> :
    <>
    {asking}
    {selection&&<MixAssembly selection={selection} accept={accept} l={l} platform={selection.current?.platform??platform}
      cancel={()=>{selectFiles(null);requestAnimationFrame(()=>{
        if(clip)pane?.querySelector<HTMLButtonElement>('[data-testid=clip-append]')?.focus()
        else retryImport.current?.focus()
      })}}
      commit={({file,info,history,marker,platform:active})=>{
        dirty.current=true
        setClip({file,info,url:URL.createObjectURL(file),platform:active,store,keep,departing:pendingSave,assembly:{history,marker},
          sourceRequested:()=>{sourcePending.current=false}})
        selectFiles(null)
      }}/>}
    {clip ? <div hidden={!!selection} className="cvcut-stage" inert={departure==="saving"} aria-busy={departure==="saving"}>
        <Workbench key={clip.url} clip={clip} l={l} dirty={dirty} exit={leave} closeable={!!onClose&&!pane}
          staging={!!selection} append={chooseFiles} accept={accept}/>
      </div> : !selection&&
    <>{header}
      {busy && <div className="cvcut-loading" role="status"><progress/><strong>{transcribing ? translate("transcribing") : translate("processing")}</strong>
        <Button variant="native" size="unstyled" onClick={()=>{reading.current?.abort();setSpeech("idle");setOpening("idle")}}>{translate("cancel")}</Button></div>}
      {notice && rescue && <p className="cvcut-notice" role="alert">{notice}</p>}
      {rescue && !busy && <div className="cvcut-loading">
        <a className="primary" href={rescue} download="Codevalanche-demo.mp4">{translate("source")}</a>
        {!busy && <Button variant="native" size="unstyled" onClick={()=>leave()}>{translate("cancel")}</Button>}
      </div>}
      {!busy && !rescue && <div className="cvcut-start">
        <div className="cvcut-headline"><h1>{recording ? translate("record") : l("mix.editor.welcome")}</h1>
          {pane&&<small>{l("mix.editor.localWorkspace")}</small>}
        </div>

        <RecordApp translate={translate} webcamLabel={l("mix.editor.webcam")} onActive={setRecording}
          discard={{question:discardTake,action:l("mix.editor.discard")}}
          onReady={(file,microphone,clicks)=>void open(file,{file,microphone,clicks,title:clicks.length ? productName + " " + mixName : l("mix.editor.myApp")})}/>
        <div inert={recording} hidden={recording}>
        <div className="cvcut-format-label">{l("mix.pieces.choose")}</div>
        <Presets active={platform} select={choose} l={l}/>
        <div className="cvcut-paths">
          <Button variant="native" size="unstyled" ref={retryImport} data-testid="clip-upload" className={over?"over":""} onClick={()=>input.current?.click()}
            onDragOver={e=>{ e.preventDefault();setDrop("over") }} onDragLeave={()=>setDrop("away")}
            onDrop={e=>{e.preventDefault();setDrop("away");chooseFiles(Array.from(e.dataTransfer.files))}}>
            <Glyph name="file"/><span><strong>{l("mix.pieces.add")}</strong>
            <small>{inputLabel+" / "+imageFormats+" · "+inUnit(l,5,"minute")+" · "+fileLimit}</small></span>
          </Button>
          <Button variant="native" size="unstyled" ref={editAudio} data-testid="clip-audio" onClick={()=>soundPicker.current?.click()}>
            <Glyph name="sound"/><span><strong>{l("mix.editor.editAudio")}</strong>
            <small>{l("mix.editor.audioHint")}</small></span>
          </Button>
          <Input variant="bare" type="file" hidden ref={soundPicker} accept=".wav,.mp3,.ogg,.m4a,.mp4,audio/*,video/mp4" onChange={e=>{
            const f=e.currentTarget.files?.[0];e.currentTarget.value="";if(f){setNotice("");setSound(f)}
          }}/>
          <Input variant="bare" type="file" multiple hidden ref={input} data-testid="clip-files-input" accept={accept} onChange={e=>{
            chooseFiles(Array.from(e.currentTarget.files??[]));e.currentTarget.value=""
          }}/>
        </div>
        {notice && !fromRecent && <p className="cvcut-notice" role="alert">{notice}</p>}
        {!!examples?.length && <div className="cvcut-row cvcut-demos"><small>{l("mix.editor.tryArcade")}</small>
          {examples.map((x,i)=><Button variant="native" size="unstyled" key={i} data-testid={"clip-demo-"+i} onClick={()=>void open(x.load())}><Glyph name="play"/>{x.label}</Button>)}
          <Button variant="native" size="unstyled" data-testid="clip-demo-audio" onClick={()=>{setNotice("");setSound(examples[0].load())}}><Glyph name="sound"/>{l("mix.editor.audioOnly")}</Button></div>}
        <RecentProjects store={store} l={l} onOpen={id=>void openProject(id)}
          failed={notice && fromRecent ? {id:fromRecent, reason:notice} : undefined}/>
        </div>
      </div>}
    </>}
    </>
  const choice=modelChoice && typeof modelChoice.modelId==="string" && /^[a-zA-Z0-9._-]{1,192}$/.test(modelChoice.modelId) &&
    !/^(?:auto|codevalanche-auto)$/i.test(modelChoice.modelId) &&
    (modelChoice.driverId==="anthropic" || modelChoice.driverId==="gemini")
    ? {driverId:modelChoice.driverId,modelId:modelChoice.modelId,connectionId:modelChoice.connectionId} : null
  const editor=<MixChoice.Provider value={choice}>{content}</MixChoice.Provider>
  if (!onClose) return <div className="cvcut" lang={locale}>{editor}</div>
  if (pane) return createPortal(<div className="cvcut cvcut-embedded" data-testid="mix-workspace-editor"
    role="region" aria-label={productName + " " + l("mix.name")} lang={locale} data-capturing={recording}
    onKeyDown={e=>e.stopPropagation()} onClick={e=>e.stopPropagation()} onPaste={e=>e.stopPropagation()} onDrop={e=>e.stopPropagation()}>
    <MixProject.Provider value={project ? { ...project, scope } : null}>{editor}</MixProject.Provider>
  </div>,pane)
  return createPortal(<dialog className="cvcut" lang={locale} aria-label={productName + " " + l("mix.name")} ref={dialog}
    onKeyDown={e=>e.stopPropagation()} onClick={e=>e.stopPropagation()} onPaste={e=>e.stopPropagation()} onDrop={e=>e.stopPropagation()}
    onCancel={e=>{e.preventDefault();leave(true)}}>{editor}</dialog>,document.body)
}
