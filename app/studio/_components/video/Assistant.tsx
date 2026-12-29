"use client"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Textarea } from "@/components/ui/textarea"
import { MixError } from "../../../../lib/desktop/video/error.ts"
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react"
import { arrangementPrompt,projectSheet,readSheet,parseArrangement,perform,type MixAction } from "./arrangement.ts"
import { buildPrompt, parsePlan, type MixHistory, type MontageRequest, type Proposal } from "../../../../lib/desktop/video/model.ts"
import { requestMixAgent, requestStudioMixAgent } from "./mixAgent.ts"
import { MixProject, useMixChoice, confirmedText, destination } from "./modelChoice.ts"
import { useProjectReply } from "./useProjectReply.ts"
import type { MixAgentBridge } from "../../../../lib/contracts/mix/agent.ts"
import { isPauseAvailable } from "../../../../lib/desktop/video/plan.ts"
import type { ClipAnalysis } from "./media/analyze.ts"
import { clock, localTime } from "./player.ts"
import { Glyph, inUnit, names, type Words } from "./ui.tsx"

type MixProposalBatch = { base: MixHistory, input: MontageRequest, prompt: string }
export function Assistant({ l, info, history, marker, mark, apply, seek, highlight, disabled, openBrief, audioOnly=false, preview, commit }: {
  preview?:(h:MixHistory|null)=>void
  commit?:(h:MixHistory)=>void
  openBrief?:()=>void
  audioOnly?: boolean
  l: Words, info: ClipAnalysis, history: MixHistory, marker: number, mark: () => void,
  apply: (list: Proposal[]) => MixHistory["present"] | void, seek: (time: number) => void, highlight: (list: Proposal[]) => void, disabled: boolean
}) {
  const project=useContext(MixProject)
  const [handoff,stage]=useState<{batch:MixProposalBatch,previous?:string, text:string}|null>(null)
  const [edits,showEdits]=useState<MixAction[]>([])
  const [planned,plan]=useState<MixAction[]>([])
  const [requested,remember]=useState("")
  const [receipt,record]=useState<{target:MixHistory["present"],request:string}|null>(null)
  const [request, setRequest] = useState(audioOnly?
    l("mix.assistant.audioPrompt") :
    l("mix.assistant.videoPrompt"))
  const host=(window as Window & {codevalancheDesktop?:{windowControls?: Partial<MixAgentBridge>}}).codevalancheDesktop?.windowControls
  const canAsk=typeof host?.mixPost==="function" && typeof host.mixPostCancel==="function"
  const choice=useMixChoice()
  const pending=useRef<AbortController|null>(null)
  const [consent, setConsent] = useState<"closed" | "asking">("closed")
  const asking = consent === "asking"
  useEffect(()=>()=>{pending.current?.abort()},[])
  useEffect(()=>{ pending.current?.abort();showEdits([]);plan([]);stage(null);setBatch(null);setItems([]);select([]);setError("");remember("") },
    [history,marker,choice?.driverId,choice?.connectionId,choice?.modelId])
  const [batch, setBatch] = useState<MixProposalBatch | null>(null)
  const [items, setItems] = useState<Proposal[]>([])
  const [chosen, setChosen] = useState<Proposal[]>([])
  const [error, setError] = useState("")
  useEffect(()=>{
    if(!preview)return
    if(!planned.length){preview(null);return}
    try{preview(perform(history,planned))}catch{preview(null);setError(l("mix.assistant.invalidPlan"))}
  },[history,planned,preview])
  const latest = useRef({history, disabled, apply})
  useEffect(()=>{latest.current={history,disabled,apply}},[history,disabled,apply])
  function select(selection: Proposal[]) {
    setChosen(selection)
    highlight(selection)
  }
  function clear() {
    pending.current?.abort()
    stage(null);showEdits([]);plan([])
    setBatch(null); setItems([]); select([]); setError("");remember("")
  }
  function read(b: MixProposalBatch, text: string, automatic=false) {
    try {
      const proposed = parsePlan(text, b.base, b.input)
      if(proposed.some(p=>(audioOnly&&p.op.type==="variant") || (info.audio!=="decoded"&&p.op.type==="sound")))throw new MixError("unsupported")
      const current=latest.current
      if(automatic && proposed.length && !current.disabled && current.history===b.base) {
        current.apply(proposed);clear();return
      }
      setItems(proposed); select(proposed)
      setError(proposed.length ? "" : l("mix.assistant.noEdits"))
      setBatch(null)
    } catch { setError(l("mix.assistant.invalidPlan")) }
  }
  async function ask(b:MixProposalBatch,external=false){
    if(disabled || pending.current || b.base!==history) return
    const task=new AbortController()
    pending.current=task
    stage(null);setConsent("asking");setError("")
    try {
      const input={kind:"montage" as const,prompt:b.prompt}
      const text=await (external && choice ? requestStudioMixAgent(input,choice,{
        signal:task.signal,confirmText:preview=>confirmedText(preview,choice,b.prompt),
      }) : requestMixAgent(input,{
        signal:task.signal,confirmText:preview=>preview.provider==="creator-local" && preview.prompt===b.prompt,
      }))
      if(!task.signal.aborted && latest.current.history===b.base) read(b,text)
    } catch {
      if(!task.signal.aborted) setError(external ? l("mix.cloud.failed") : l("mix.assistant.failed"))
    } finally {
      if(pending.current===task){pending.current=null;setConsent("closed")}
    }
  }
  function prepare(local: boolean,quick=false,draft=request) {
    clear()
    const pauses = (info.audio==="decoded"?info.pauses:[])
      .filter(p => isPauseAvailable(history.present, marker, p))
    const input = { markerMs: marker, request: local ? "Review pauses" : draft, pauses }
    try {
      const b = { base: history, input, prompt: buildPrompt(history, input) }
      if(audioOnly)b.prompt+="\nAudio only. Ignore video variants. Never request a variant."
      else if(info.audio!=="decoded")b.prompt+="\nNo verified audio track. Never request a sound edit."
      if (local) {
        const operations:object[] = pauses.slice(0,quick?62:64).map(p => ({ type: "cut", ...p, reason: audioOnly ?
          l("mix.assistant.quietInterval") : l("mix.assistant.littleMovement") }))
        if(quick){
          const platform=history.present.variants[0].platform==="youtube"?"shorts":"youtube"
          if(!audioOnly&&!history.present.variants.some(v=>v.platform===platform))
            operations.push({type:"variant",platform,mode:"fit",position:.5,reason:l("mix.assistant.secondFormat")})
          if(info.audio==="decoded"&&!history.present.sound)
            operations.push({type:"sound",gain:1,fadeInMs:80,fadeOutMs:180,reason:l("mix.assistant.smoothFades")})
        }
        read(b, JSON.stringify({ operations }),quick)
      } else {remember(draft.trim());setBatch(b)}
    } catch { setError(l("mix.assistant.missingRequest")) }
  }
  const fromComposer=useRef((_text:string)=>{})
  useLayoutEffect(()=>{
    fromComposer.current=(text:string)=>{
      if(disabled || asking || !openBrief)return
      openBrief()
      if(text.trim() && text.trim()!==handoff?.text && (text.trim()!==requested || (!batch&&!items.length))) prepare(false,false,text.trim())
    }
  })
  const register=openBrief?project?.register:undefined
  const available=!disabled&&!asking&&!!register
  useLayoutEffect(()=>{
    if(available)return register?.(text=>fromComposer.current(text))
  },[available,register])
  const latestTurn=useProjectReply(project,handoff?.batch.base===history?handoff:null)
  const brief=batch ? [
    ...(openBrief?[]:[batch.input.request]),
    ...(openBrief&&preview?[projectSheet(batch.base,info.audio==="decoded")]:["Mix · "+l("mix.result.duration")+" "+clock(batch.base.sourceDurationMs)+" · "+l("mix.assistant.keepMoment")+" "+clock(batch.input.markerMs)]),
  ].join("\n") : ""
  function addToChat(text:string) {
    if(!project || !batch || disabled || asking || handoff?.batch===batch)return
    stage({batch,text:openBrief?batch.input.request+"\n\n"+text:text,previous:latestTurn?.id})
    project.add(text)
  }
  useEffect(()=>{
    if(!latestTurn||!batch||handoff?.batch!==batch||handoff.previous===latestTurn.id||
       history!==batch.base||asking||disabled)return
    if(latestTurn.question!==handoff.text&&!latestTurn.question.endsWith("\n\n"+handoff.text))return
    const raw=latestTurn.answer.trim()
    const fence=/^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/i.exec(raw)
    stage(null)
    const reply=fence?.[1]??raw
    const sheet=preview&&commit?readSheet(reply):null
    if(sheet||preview&&commit&&/^\s*\{\s*"edits"\s*:/.test(reply)){
      openBrief?.()
      try{
        const list=parseArrangement(sheet??reply,history,info.audio==="decoded")
        perform(history,list)
        setBatch(null);showEdits(list);plan(list);seek(list[0].time)
      }catch{setError(l("mix.assistant.invalidPlan"))}
      return
    }
    // A normal chat answer is advice, not a rejected edit plan.
    if(handoff.text!==batch.prompt && !/^\s*\{\s*"operations"\s*:/.test(fence?.[1]??raw))return
    openBrief?.()
    read(batch,fence?.[1]??raw)
  },[latestTurn,batch,handoff,history,asking,disabled])
  function applySelected(){
    if(disabled||!chosen.length)return
    const next=apply(chosen)
    if(!next&&!audioOnly)return
    if(next&&requested){record({target:next,request:requested});setRequest("")}
    clear()
  }
  const direct=batch&&<>
    {choice && <Button variant="native" size="unstyled" data-testid="clip-ask-studio" disabled={asking || disabled} onClick={()=>void ask(batch,true)}>
      {l("mix.cloud.approve")} · {destination(choice)}
    </Button>}
    {canAsk && <Button variant="native" size="unstyled" data-testid="clip-ask" className={project?undefined:"primary"} disabled={asking || disabled} onClick={()=>void ask(batch)}>
      {l("mix.assistant.submit")+" · "+l("mix.post.localAi")}
    </Button>}
  </>
  return <section className="cvcut-panel cvcut-assistant" aria-busy={asking}>
    <h3><Glyph name="agent"/>{l("mix.assistant.heading")}</h3>
    {requested&&(!openBrief||!!items.length)&&<p className="cvcut-brief" dir="auto">{requested}</p>}
    {!batch && !items.length && !edits.length && <>
      {receipt?.target===history.present&&<p dir="auto" data-testid="clip-last-request" className="cvcut-brief">{receipt.request}</p>}
      {!openBrief && (project || canAsk || choice) && <>
        <small>{project?.chat ?? (choice ? l("mix.cloud.choice")+" · "+choice.modelId : l("mix.assistant.selectedAgent"))}</small>
        <Textarea variant="bare" rows={3} dir="auto" maxLength={2048} aria-label={l("mix.assistant.request")}
          value={request} placeholder={l(audioOnly?"mix.assistant.audioPrompt":"mix.assistant.videoPrompt")}
          onChange={e => setRequest(e.target.value)}/>
        <Button variant="native" size="unstyled" data-testid="clip-prepare" className="primary" disabled={!request.trim() || disabled} onClick={() => prepare(false)}>{l("mix.assistant.prepare")}<Glyph name="right" turns/></Button>
        <small>{l("mix.assistant.privacy")}</small>
        <small>{l("mix.assistant.capabilities")}</small>
        <hr/>
      </>}
      <p>{l("mix.assistant.markHint")}</p>
      <Button variant="native" size="unstyled" onClick={() => { clear(); mark() }} disabled={disabled}><Glyph name="mark"/>{l("mix.assistant.keepMoment")} · {clock(marker)}</Button>
      <Button variant="native" size="unstyled" onClick={()=>prepare(true,true)} disabled={disabled} data-testid="clip-quick" className={canAsk||choice?undefined:"primary"}>
        <Glyph name="agent"/>{l("mix.assistant.quickEdit")}
      </Button>
      <small>{audioOnly ? l("mix.assistant.audioQuickHint") :
        info.audio!=="decoded" ? l("mix.assistant.formatQuickHint") :
        l("mix.assistant.videoQuickHint")}</small>
      <Button variant="native" size="unstyled" onClick={() => prepare(true)} disabled={disabled || info.audio !== "decoded"} data-testid="clip-pauses">
        <Glyph name="cut"/>{l("mix.assistant.reviewPauses")} · {info.pauses.length}
      </Button>
      {info.audio !== "decoded" && <small>{l("mix.assistant.audioUnavailable")}</small>}
    </>}
    {batch && openBrief && handoff?.batch===batch && <small role="status">{project?.draftHint}</small>}
    {batch && (!openBrief||handoff?.batch!==batch) && <>
      {project && <>
        <small dir="auto">{l("mix.result.duration")} {clock(batch.base.sourceDurationMs)} · {l("mix.assistant.keepMoment")} {clock(batch.input.markerMs)}</small>
        <Button variant="native" size="unstyled" className="primary" data-testid="clip-project-chat" disabled={disabled||asking||handoff?.batch===batch}
          onClick={()=>addToChat(brief)}><Glyph name="left" turns/>{project.label}</Button>
        <small role="status">{project.draftHint}</small>
      </>}
      {project ? <details className="cvcut-exact">
        <summary>{l("mix.assistant.exactText")}</summary>
        <p>{choice ? l("mix.cloud.notice") : l("mix.assistant.instructions")}</p>
        <Textarea variant="bare" dir="ltr" aria-label={l("mix.assistant.exactText")} rows={5} readOnly value={batch.prompt} onFocus={e => e.currentTarget.select()}/>
        {project && <Button variant="native" size="unstyled" data-testid="clip-project-plan" disabled={disabled||asking||handoff?.batch===batch}
          onClick={()=>addToChat(batch.prompt)}>{project.label} · {l("mix.assistant.exactText")}</Button>}
        {preview&&<Button variant="native" size="unstyled" data-testid="mix-track-instructions" disabled={disabled||asking||handoff?.batch===batch}
          onClick={()=>addToChat(arrangementPrompt(batch.base,info.audio==="decoded"))}>{project.label} · {l("mix.layers.stack")}</Button>}
        {openBrief&&direct}
      </details> : <>
        <p>{choice ? l("mix.cloud.notice") : l("mix.assistant.instructions")}</p>
        <Textarea variant="bare" dir="ltr" aria-label={l("mix.assistant.exactText")} rows={5} readOnly value={batch.prompt} onFocus={e => e.currentTarget.select()}/>
      </>}
      {project && !openBrief && choice&&<small>{l("mix.cloud.notice")}</small>}
      {asking&&<span role="status">{l("mix.assistant.wait")}</span>}
      {!openBrief&&direct}
    </>}
    {!!edits.length&&<>
      <small role="status">{l("mix.layers.preview")} · {planned.length} / {edits.length}</small>
      {edits.map((item,i)=><div key={i} className="cvcut-suggestion" data-testid="mix-action">
        <label><Checkbox checked={planned.includes(item)} disabled={disabled}
          onChange={e=>plan(edits.filter(x=>x===item?e.target.checked:planned.includes(x)))}/>
          <span dir="auto">{item.label}<small>{item.reason}</small></span></label>
        <Button variant="native" size="unstyled" className="subtle" disabled={disabled} onClick={()=>seek(item.time)}>{clock(item.time)}</Button>
      </div>)}
      <div className="mix-plan-actions"><Button variant="native" size="unstyled" className="primary" data-testid="mix-accept" disabled={disabled||!planned.length}
        onClick={()=>{
          try{const next=perform(history,planned);commit?.(next);clear()}
          catch{setError(l("mix.assistant.invalidPlan"))}
        }}>{l("mix.assistant.applySelected")} · {planned.length}</Button>
      <Button variant="native" size="unstyled" disabled={disabled} onClick={clear}>{l("mix.assistant.dismiss")}</Button></div>
    </>}
    {items.map((item, i) => {
      const op = item.op
      const time = op.type === "cut" ? localTime(history.present, op.startMs) : null
      return <div key={i} className="cvcut-suggestion">
        <label><Checkbox disabled={disabled} checked={chosen.includes(item)} onChange={e => select(items.filter(p=>p===item?e.target.checked:chosen.includes(p)))}/>
          <span>{op.type === "sound"?l("mix.assistant.volumePrefix")+Math.round(op.sound.gain*100)+"% · "+op.sound.fadeInMs+" / "+inUnit(l,op.sound.fadeOutMs,"millisecond"):
            op.type === "cut" ? clock(op.startMs)+" – "+clock(op.endMs) : op.type === "variant" ? names[op.variant.platform]+" · "+(op.variant.mode==="fit"?l("mix.assistant.fit"):l("mix.assistant.fill")) : l("mix.assistant.moveToStart")+" · "+clock(item.base.segments.find(s=>s.id===op.id)?.startMs??0)}
          <small>{item.reason}</small></span></label>
        {time!==null && <Button variant="native" size="unstyled" className="subtle" onClick={()=>seek(time)}>{l("mix.assistant.showInTimeline")}</Button>}
      </div>
    })}
    {items.length>0 && <><small>{l("mix.assistant.sourceTimes")}</small>
      <Button variant="native" size="unstyled" className="primary" data-testid="clip-apply" disabled={disabled || !chosen.length} onClick={applySelected}>{l("mix.assistant.applySelected")} · {chosen.length}</Button></>}
    {error && <p role="status">{error}</p>}
    {(batch || items.length>0) && <Button variant="native" size="unstyled" onClick={clear}>{asking ? l("mix.recent.cancel") : l("mix.assistant.dismiss")}</Button>}
  </section>
}
