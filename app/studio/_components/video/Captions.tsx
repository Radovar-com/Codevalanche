"use client"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { captionFormat, mixName } from "../../../../lib/contracts/mix/names.ts"
import { MixError } from "../../../../lib/desktop/video/error.ts"
import { useId, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { Montage, Operation } from "../../../../lib/desktop/video/model.ts"
import {
  formatSrt, maxCaptionChars, maxCaptions, minCaptionMs, mountedCaptions, parseSrt, type Caption,
} from "../../../../lib/desktop/video/captions.ts"
import { clock, locate } from "./player.ts"
import { Glyph, type Words } from "./ui.tsx"
import type { RecordWords } from "./recordWords.ts"
import { Trash2 } from "../../../../components/ui/icons/definitions"

export type PendingCaption = {
  index:number, startMs:number, endMs:number, current?:Caption, text:string, from:string, to:string
}
/** The caption as it would be saved now, or null while its text or times are not ready. */
export function finishedCaption({ text, from, to, startMs, endMs }: PendingCaption): Caption | null {
  const cue = { startMs: Math.round(Number(from) * 1000), endMs: Math.round(Number(to) * 1000), text: text.trim() }
  return from !== "" && to !== "" && cue.startMs >= startMs && cue.endMs <= endMs && cue.endMs - cue.startMs >= minCaptionMs &&
    cue.text && Array.from(text).length <= maxCaptionChars ? cue : null
}
type CaptionsProps = {
  draft:PendingCaption|null, update:(value:PendingCaption|null)=>void,
  r: RecordWords, remove: (phrase:Caption) => void,
  l: Words, m: Montage, time: number, seek: (ms: number) => void,
  edit: (op: Operation, label: string) => void, disabled: boolean
}

export function ExportSrt({ phrases, l }: { phrases: readonly Caption[], l:Words }) {
  const [url,setUrl]=useState("")
  useLayoutEffect(()=>{
    if(!phrases.length){setUrl("");return}
    const src=URL.createObjectURL(new Blob(["\uFEFF",formatSrt(phrases)],{type:"application/x-subrip;charset=utf-8"}))
    setUrl(src)
    return ()=>URL.revokeObjectURL(src)
  },[phrases])
  return url ? <a className="cvcut-srt" href={url} download={mixName + ".srt"} data-testid="mix-srt"
    aria-label={l("mix.workbench.export")+" "+captionFormat}><Glyph name="save"/>{captionFormat}</a> : null
}

export function Captions({ draft,update,l, r, remove, m, time, seek, edit, disabled }: CaptionsProps) {
  const source = m.captions ?? []
  const mounted = useMemo(() => mountedCaptions(m), [m])
  const { segment, sourceMs, index } = locate(m, time)
  const current = source.find(c => c.startMs <= sourceMs && sourceMs < c.endMs)
  // Default to the entire free span around the playhead, bounded by this piece.
  let { startMs, endMs } = segment
  for (const cue of source) {
    if (cue.endMs <= sourceMs) startMs = Math.max(startMs, cue.endMs)
    if (cue.startMs > sourceMs) endMs = Math.min(endMs, cue.startMs)
  }
  // A cue can span several pieces. Preserve its original bounds when editing the text.
  if (current) {
    startMs = Math.min(startMs, current.startMs)
    endMs = Math.max(endMs, current.endMs)
  }
  const bounds = draft ?? {index,startMs,endMs,current}
  const timing=useRef<HTMLDetailsElement>(null)
  function showFields(){
    const body=timing.current
    if(!body)return
    body.open=true
    requestAnimationFrame(()=>{
      if(!body.isConnected)return
      const field=body.querySelector("textarea")
      field?.focus({preventScroll:true})
      body.querySelector(".cvcut-fields")?.scrollIntoView({block:"nearest"})
    })
  }
  const [error, setError] = useState("")
  const input = useRef<HTMLInputElement>(null)
  const ticket = useRef(0)
  useLayoutEffect(() => () => { ticket.current++ }, [m, disabled, draft])

  function commit(captions: Caption[], label: string) {
    try {
      mountedCaptions({ ...m, captions })
      setError("")
      edit({ type: "captions", captions }, label)
    } catch {
      setError(l("mix.captions.invalidTiming"))
    }
  }
  async function load(file: File) {
    const id = ++ticket.current
    try {
      if (file.size > 128 * 1024) throw new MixError("srt_size")
      const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer())
      if (id === ticket.current) commit(parseSrt(text), l("mix.captions.importSrt"))
    } catch {
      if (id === ticket.current) setError(l("mix.captions.invalidSrt"))
    }
  }
  return <section className="cvcut-panel" data-testid="clip-caption-panel">
    <div className="cvcut-row">
      <h3>{r("localCaptions")} <small>{mounted.length}/{maxCaptions}</small></h3>
      <span className="cvcut-grow"/>
      <ExportSrt phrases={mounted} l={l}/>
    </div>
    {mounted.length > 0 && <div className="cvcut-transcript" aria-label={r("transcript")}>
      {mounted.map((cue, row) => <div key={cue.startMs} className="cvcut-sentence">
        <Button variant="native" size="unstyled" type="button" disabled={disabled} onClick={() => {if(!draft)seek(cue.startMs);showFields()}}
          aria-pressed={cue.startMs <= time && time < cue.endMs}>
          <small dir="ltr">{clock(cue.startMs)}</small><bdi>{cue.text}</bdi>
        </Button>
        <Button variant="native" size="unstyled" type="button" data-testid={"cut-phrase-"+row} title={r("cutPhrase")}
          aria-label={r("cutPhrase")+" · "+cue.text} disabled={disabled} onClick={()=>remove(cue)}><Trash2/></Button>
      </div>)}
      <small>{r("cutPhrase")} · {r("undo")}</small>
    </div>}
    <details ref={timing} className="cvcut-caption-fields" open={!!draft||!mounted.some(cue => cue.words?.length)}>
    <summary>{l("mix.captions.editTiming")}</summary>
    <div className="cvcut-fields">
    <strong>{l("mix.captions.piece")} {bounds.index + 1} · <bdi dir="ltr">{clock(bounds.startMs)} – {clock(bounds.endMs)}</bdi></strong>
    <small>{l("mix.captions.sourceTimes")}</small>
    <CaptionDraft l={l} disabled={disabled} draft={draft} bounds={bounds} update={update}
      cancel={r("cancel")} pause={() => seek(time)}
      save={cue => commit([...source.filter(c => c !== bounds.current), cue], bounds.current
        ? l("mix.captions.edit") : l("mix.captions.add"))}/>
    {current && !draft && <Button variant="native" size="unstyled" className="subtle" disabled={disabled} data-testid="clip-caption-delete"
      onClick={() => commit(source.filter(c => c !== current), l("mix.captions.remove"))}>
      {l("mix.captions.remove")}
    </Button>}
    {error && <small role="alert">{error}</small>}
    <hr/>
    <Input variant="bare" hidden type="file" accept=".srt" ref={input} disabled={disabled||!!draft} aria-label={l("mix.captions.srtFile")}
      onChange={e => {
        const file = e.currentTarget.files?.[0]
        e.currentTarget.value = ""
        if (file) void load(file)
      }}/>
    <Button variant="native" size="unstyled" disabled={disabled||!!draft} onClick={() => input.current?.click()}>{source.length
      ? l("mix.captions.replaceSrt") : l("mix.captions.importLocal")}</Button>
    </div>
    </details>
  </section>
}

function CaptionDraft({ l, draft, bounds, update, cancel, disabled, pause, save }: {
  l:Words, draft:PendingCaption|null, bounds:Pick<PendingCaption,"startMs"|"endMs"|"current"|"index">,
  update:CaptionsProps["update"], cancel:string, disabled:boolean, pause:()=>void, save:(c:Caption)=>void
}) {
  const countId=useId(), timeId=useId(), lengthId=useId()
  const {startMs,endMs,current}=bounds
  const initial={...bounds,text:current?.text??"",from:String((current?.startMs??startMs)/1000),to:String((current?.endMs??endMs)/1000)}
  const value=draft??initial
  const {text,from,to}=value
  function patch(change:Partial<Pick<PendingCaption,"text"|"from"|"to">>){
    const next={...value,...change}
    update(next.text===initial.text&&next.from===initial.from&&next.to===initial.to?null:next)
  }
  const a = Math.round(Number(from) * 1000), b = Math.round(Number(to) * 1000)
  const valid = from !== "" && to !== "" && a >= startMs && b <= endMs && b - a >= minCaptionMs
  const count = Array.from(text).length
  const changed = text.trim() !== current?.text || current?.startMs !== a || current?.endMs !== b
  const cue=finishedCaption(value)
  const enabled=!disabled&&!!cue&&changed
  function submit(){if(enabled&&cue)save(cue)}
  return <>
    <Textarea variant="bare" rows={2} dir="auto" aria-invalid={count>maxCaptionChars} aria-describedby={countId}
      aria-errormessage={count>maxCaptionChars?lengthId:undefined}
      onKeyDown={e=>{
        if(e.key==="Enter"&&(e.ctrlKey||e.metaKey)&&!e.nativeEvent.isComposing){
          e.preventDefault()
          if(!e.repeat)submit()
        }
      }} disabled={disabled} data-testid="clip-caption-text" aria-label={l("mix.captions.caption")} onFocus={pause}
      placeholder={l("mix.captions.placeholder")}
      value={text} onChange={e => patch({text:e.target.value.replace(/[\r\n]+/g, " ")})}/>
    <div className="cvcut-row">
      <small>{l("mix.captions.sourceSeconds")}</small>
      <span className="cvcut-grow"/><small dir="ltr" id={countId} data-over={count>maxCaptionChars}>{count}/{maxCaptionChars}</small>
    </div>
    {count>maxCaptionChars && <small id={lengthId} role="alert">
      {l("mix.captions.overLimit").replace("{count}",(count-maxCaptionChars).toLocaleString(l.formatLocale))}
    </small>}
    <div className="cvcut-times">
      <label>{l("mix.captions.start")}
        <Input variant="bare" type="number" dir="ltr" step="0.001" min={startMs/1000} max={endMs/1000} disabled={disabled}
          onFocus={pause} value={from} aria-label={l("mix.captions.start")} aria-invalid={from===""||a<startMs||a>endMs-minCaptionMs}
          aria-describedby={!valid?timeId:undefined} onChange={e=>patch({from:e.target.value})}/>
      </label>
      <label>{l("mix.captions.end")}
        <Input variant="bare" type="number" dir="ltr" step="0.001" min={startMs/1000} max={endMs/1000} disabled={disabled}
          onFocus={pause} value={to} aria-label={l("mix.captions.end")} aria-invalid={to===""||b>endMs||b-a<minCaptionMs}
          aria-describedby={!valid?timeId:undefined} onChange={e=>patch({to:e.target.value})}/>
      </label>
    </div>
    {!valid && <small id={timeId} role="alert">{l("mix.captions.minimumLength")}</small>}
    <div className="cvcut-row cvcut-draft-actions">
    {draft&&<Button variant="native" size="unstyled" type="button" disabled={disabled} onClick={()=>update(null)}>{cancel}</Button>}
    <Button variant="native" size="unstyled" className="primary" data-testid="clip-caption-save" aria-keyshortcuts="Control+Enter Meta+Enter"
      disabled={!enabled} onClick={submit}>
      {current ? l("mix.captions.saveChanges") : l("mix.captions.add")}
    </Button>
    </div>
  </>
}
