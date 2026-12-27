"use client"
import {useEffect,useLayoutEffect,useRef,useState,type PointerEvent as Pointer,type ReactNode} from "react"
import {ArrowLeft,Check,Copy,Download,History,LayoutGrid,Pin,PinOff,Maximize,MessageSquare,Pencil,Plus,RotateCcw,RotateCw,Trash2,ZoomIn,ZoomOut,List,FileImage,FileText,FileArchive,Smartphone,Monitor,Square} from "@/components/ui/icons"
import {Button} from "@/components/ui/button"
import {Banner} from "@/components/ui/banner"
import {BusyIndicator} from "@/components/ui/screen-states"
import {Input} from "@/components/ui/input"
import {Textarea} from "@/components/ui/textarea"
import {DropdownMenu,DropdownMenuTrigger,DropdownMenuContent,DropdownMenuItem} from "@/components/ui/dropdown-menu"
import {translateCodevalancheStudio as t} from "@/lib/localization/codevalancheStudioLocalization"
import {registerOpenPage} from "@/lib/desktop/codevalancheOpenPage.ts"
import {newPageRequestId} from "@/lib/desktop/codevalanchePageRequestId.ts"
import {CodevalancheStudioPublishedPage as Page} from "./CodevalancheStudioPublishedPage"
import {CodevalancheStudioPageAskBar as AskBar} from "./CodevalancheStudioPageAskBar"
import {boardAddress,pageAddress} from "@/lib/codevalanche/workspace/codevalanchePageLink.ts"
import {useStudioArtifacts} from "./CodevalancheStudioArtifactsContext"
import type {PageCommentSend} from "./CodevalancheStudioPageComments"
import { readPageRestoreReceipt } from "../../../lib/generated/contracts/workspace-routes/page-edit-replies.ts"
import { pageFailureKey, pageResult } from "./codevalancheStudioPageFailures.ts"
import { postStudioPage } from "./codevalancheStudioPageRequests.ts"
import {exportBoard} from "./studioBoardFiles"
import {useStudioBoard} from "./useStudioBoard"
import {mergeBoard} from "./studioBoardMerge.ts"
import {frameEdges, type FrameEdge} from "@/lib/desktop/codevalanchePageLayout"
import {clamp,fit,right,placeBoardNote,resizeBoardFrame,shiftFrames,tidy,visible,type View,type Point,type StudioBoard,type StudioFrame} from "./studioBoard"

type Props={workspaceId:string;conversationId:string|null;boardId:string;seed?:StudioBoard;refresh:()=>void;send?:PageCommentSend;compose?:(text:string)=>void}
const sizes={phoneFrame:[390,844],tabletFrame:[768,1024],desktopFrame:[1366,820],freeSize:[640,480]} as const
const sizeIcons={phoneFrame:<Smartphone/>,tabletFrame:<Square/>,desktopFrame:<Monitor/>,freeSize:<Maximize/>}
const controls="flex min-h-10 shrink-0 flex-wrap items-center gap-1 border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] px-2 py-1 text-platform-caption"
const icon=(name:string,graphic:ReactNode,run:()=>void)=><Button size="icon" variant="ghost" title={name} aria-label={name} onClick={run}>{graphic}</Button>
function zoomAt(v:View,scale:number,x:number,y:number) {
  const zoom=clamp(v.zoom*scale,.005,4)
  return {x:x-(x-v.x)*zoom/v.zoom,y:y-(y-v.y)*zoom/v.zoom,zoom}
}
function nameOf(f:StudioFrame){return {pageId:f.pageId,title:f.name,latestVersion:f.version}}

export function CodevalancheStudioBoard({workspaceId,conversationId,boardId,seed,refresh,send,compose}:Props){
  const host=useStudioArtifacts()
  const file=useStudioBoard(workspaceId,boardId,seed,refresh)
  const {board,change,undo}=file
  const onScreen=useRef(board)
  useLayoutEffect(()=>{onScreen.current=board},[board])
  const area=useRef<HTMLDivElement>(null)
  const [size,measure]=useState({width:0,height:0})
  const [view,setView]=useState<View>({x:0,y:0,zoom:1})
  const [selected,select]=useState<string[]>([])
  const [opened,setOpened]=useState<{ pageId:string; tool:"interact"|"comment" }>()
  const open=(pageId:string,tool:"interact"|"comment"="interact")=>setOpened({pageId,tool})
  const [comparison,compare]=useState<"variants"|"changes">()
  const [operation,status]=useState<"busy"|ReturnType<typeof pageFailureKey>>()
  const [renaming,rename]=useState<string>()
  const focusNote=useRef<string | null>(null)
  const [drag,preview]=useState<{value:StudioBoard;guideX?:number;guideY?:number}>()
  const [custom, setCustom] = useState<{ editing: boolean; size: number[] }>({editing:false, size:[...sizes.freeSize]})
  const customSize = custom.size
  const editSize = (editing:boolean) => setCustom(current=>({...current,editing}))
  const ready=useRef(""),space=useRef(false)
  const value=drag?.value??board
  const frames=value?.frames??[]
  const single=selected.length===1?frames.find(f=>f.pageId===selected[0]):undefined
  const choices=frames.filter(f=>selected.includes(f.pageId))
  const focused=frames.find(f=>f.pageId===opened?.pageId)
  const shown=visible(frames,view,size)
  const fitAll=(b=board)=>{if(b)setView(fit([...b.frames,...b.notes.map(n=>({...n,width:210,height:112}))],size))}
  const close=()=>{setOpened(undefined);host?.setPageVersion(null);file.reload();refresh()}
  const zoom=(factor:number)=>setView(v=>zoomAt(v,factor,size.width/2,size.height/2))
  useLayoutEffect(()=>{
    const el=area.current
    if(!el)return
    const resize=()=>measure({width:el.clientWidth,height:el.clientHeight})
    const observer=new ResizeObserver(resize)
    observer.observe(el);resize()
    const wheel=(e:WheelEvent)=>{
      if((e.target as HTMLElement).closest("textarea,input"))return
      e.preventDefault()
      const rect=el.getBoundingClientRect()
      setView(v=>e.ctrlKey||e.metaKey?zoomAt(v,Math.exp(-e.deltaY*.002),e.clientX-rect.x,e.clientY-rect.y)
        :{...v,x:v.x-(e.shiftKey?e.deltaY:e.deltaX),y:v.y-(e.shiftKey?0:e.deltaY)})
    }
    el.addEventListener("wheel",wheel,{passive:false})
    return ()=>{observer.disconnect();el.removeEventListener("wheel",wheel)}
  },[!!board,opened,comparison])
  useLayoutEffect(()=>{
    const dimensions=size.width+"x"+size.height
    if(ready.current!==dimensions&&board&&size.width&&size.height){
      fitAll()
      ready.current=dimensions
    }
  },[board,size])
  useEffect(()=>{
    if(!conversationId||!board||focused)return
    return registerOpenPage(workspaceId,conversationId,async()=>({
      version:await file.flush(),manualEdits:file.writing||file.canUndo,board:{id:boardId,selected,visible:shown.map(f=>f.pageId),chosen:board.chosen??undefined}
    }))
  })
  function add(name:string,width:number,height:number,original?:StudioFrame){
    if(!board||file.busy||frames.length>=50)return
    const frame={pageId:"",version:0,name:name.slice(0,160),width,height,x:frames.length?Math.max(...frames.map(right))+48:0,y:original?.y??0,locked:false}
    const title=name.replaceAll("&","&amp;").replaceAll("<","&lt;")
    const source='<!doctype html><meta name="viewport" content="width=device-width"><style>body{padding:6%;color:var(--page-text);font-family:var(--page-font,system-ui)}</style><h1 data-cv-anchor="title">'+title+'</h1>'
    const task=change({...board,frames:[...frames,frame]},original?{duplicatePageId:original.pageId}:{createPage:{source,title:frame.name}})
    void task?.then(saved=>{
      fitAll({...board,frames:[...frames,frame]})
      select([saved.frames.at(-1)!.pageId]);area.current?.focus()
    }).catch(()=>{})
    editSize(false)
  }
  function duplicate(){if(single)add(single.name+" 2",single.width,single.height,single)}
  function remove(){
    if(!board)return
    const rest=frames.filter(f=>!selected.includes(f.pageId)||f.locked)
    if(rest.length!==frames.length){
      change({...board,frames:rest,chosen:rest.some(f=>f.pageId===board.chosen)?board.chosen:null})
      select([])
    }
  }
  function addNote(kind:"note"|"heading"){
    if(!board||file.busy||board.notes.length>=100)return
    const id=newPageRequestId()
    const {x,y,view:next}=placeBoardNote(board,view,size)
    if(!change({...board,notes:[...board.notes,{id,kind,text:"",x,y}]}))return
    focusNote.current=id
    setView(next)
    select([])
  }
  useEffect(()=>{
    function fitShortcut(e:KeyboardEvent) {
      if(!area.current||!(e.ctrlKey||e.metaKey)||e.altKey||e.shiftKey||
        (e.key!=="0"&&e.code!=="Digit0"&&e.code!=="Numpad0"))return
      if(!area.current.contains(document.activeElement)&&!area.current.matches(":hover"))return
      if((e.target as HTMLElement)?.closest?.("input,textarea,[contenteditable=true]"))return
      e.preventDefault()
      e.stopPropagation()
      fitAll()
    }
    function key(e:KeyboardEvent){
      if(e.defaultPrevented||!board||(e.target as HTMLElement)?.closest?.('input,textarea,[contenteditable=true],[role=menu],[role=menuitem]'))return
      if(comparison){if(e.key==="Escape")compare(undefined);return}
      if(focused){if(e.key==="Escape"){e.preventDefault();close()}return}
      if(!area.current?.contains(document.activeElement)&&document.activeElement!==document.body)return
      const ctrl=e.ctrlKey||e.metaKey,k=e.key.toLowerCase(),step=e.shiftKey?10:1
      if(ctrl&&k==="0")fitAll()
      else if(ctrl&&k==="z")undo(e.shiftKey)
      else if(ctrl&&k==="d"&&single)duplicate()
      else if(k==="delete"||k==="backspace")remove()
      else if(k==="escape")select([])
      else if(k==="enter"&&single)open(single.pageId)
      else if(k===" ")space.current=true
      else if(k.startsWith("arrow")&&selected.length) {
        const dx=(k==="arrowright"?1:k==="arrowleft"?-1:0)*step,dy=(k==="arrowdown"?1:k==="arrowup"?-1:0)*step
        change({...board,frames:shiftFrames(frames,selected,dx,dy,0).frames})
      }else return
      e.preventDefault()
    }
    const up=(e:KeyboardEvent)=>{if(e.key===" ")space.current=false}
    const blur=()=>{space.current=false}
    window.addEventListener("keydown",fitShortcut,true)
    window.addEventListener("keydown",key);window.addEventListener("keyup",up);window.addEventListener("blur",blur)
    return ()=>{window.removeEventListener("keydown",fitShortcut,true);window.removeEventListener("keydown",key);window.removeEventListener("keyup",up);window.removeEventListener("blur",blur)}
  })

  const contacts=useRef(new Map<number,Point>())
  const cancelDrag=useRef<(()=>void)|null>(null)
  function start(e:Pointer,frame?:StudioFrame,resize:false|FrameEdge=false,note?:string){
    if(!board||file.busy||e.button>1)return
    if((e.target as HTMLElement).closest("input,textarea,button"))return
    const el=area.current!
    el.focus({preventScroll:true})
    if(e.pointerType==="touch"){
      contacts.current.set(e.pointerId,{x:e.clientX,y:e.clientY})
      if(contacts.current.size>1){cancelDrag.current?.();return}
    }
    const pan=space.current||e.button===1||(!frame&&!note)
    let ids=selected
    if(!pan&&frame){
      ids=e.shiftKey?(ids.includes(frame.pageId)?ids.filter(i=>i!==frame.pageId):[...ids,frame.pageId]):ids.includes(frame.pageId)?ids:[frame.pageId]
      select(ids)
    }else if(!space.current)select([])
    const x=e.clientX,y=e.clientY
    let final:StudioBoard|undefined
    function move(ev:PointerEvent){
      if(ev.pointerId!==e.pointerId||contacts.current.size>1)return
      if(Math.hypot(ev.clientX-x,ev.clientY-y)<3)return
      if(pan){setView({...view,x:view.x+ev.clientX-x,y:view.y+ev.clientY-y});return}
      const dx=Math.round((ev.clientX-x)/view.zoom),dy=Math.round((ev.clientY-y)/view.zoom)
      if(note) {
        final={...board!,notes:board!.notes.map(n=>n.id===note?{...n,x:n.x+dx,y:n.y+dy}:n)}
        preview({value:final})
      }else if(frame&&!frame.locked){
        if(resize){
          final={...board!,frames:frames.map(f=>f===frame?resizeBoardFrame(f,resize,dx,dy):f)}
          preview({value:final})
        }else{
          const {frames:next,guideX,guideY}=shiftFrames(frames,ids,dx,dy,ev.altKey?0:5/view.zoom)
          final={...board!,frames:next};preview({value:final,guideX,guideY})
        }
      }
    }
    function cancel(){
      window.removeEventListener("pointermove",move);window.removeEventListener("pointerup",end);window.removeEventListener("pointercancel",cancel)
      cancelDrag.current=null;preview(undefined)
    }
    function end(ev:PointerEvent){if(ev.pointerId!==e.pointerId)return;cancel()
      // The board can be read again during a drag. Only the drag goes on top of it.
      const now=onScreen.current
      if(final)change(now&&now!==board?mergeBoard(board!,final,now,newPageRequestId):final)
    }
    cancelDrag.current=cancel
    window.addEventListener("pointermove",move);window.addEventListener("pointerup",end);window.addEventListener("pointercancel",cancel)
  }
  useEffect(()=>{
    function pinch(e:PointerEvent) {
      const points=contacts.current
      if(!points.has(e.pointerId))return
      const [a,b]=points.values()
      points.set(e.pointerId,{x:e.clientX,y:e.clientY})
      if(!a||!b||!area.current)return
      const [c,d]=points.values(),rect=area.current.getBoundingClientRect()
      const delta=Math.hypot(c.x-d.x,c.y-d.y)/Math.max(1,Math.hypot(a.x-b.x,a.y-b.y))
      setView(v=>zoomAt(v,delta,(a.x+b.x)/2-rect.x,(a.y+b.y)/2-rect.y))
    }
    const up=(e:PointerEvent)=>{contacts.current.delete(e.pointerId)}
    window.addEventListener("pointermove",pinch);window.addEventListener("pointerup",up);window.addEventListener("pointercancel",up)
    return ()=>{window.removeEventListener("pointermove",pinch);window.removeEventListener("pointerup",up);window.removeEventListener("pointercancel",up);cancelDrag.current?.()}
  },[])
  const error=file.error?<Banner tone="danger" action={<Button size="sm" variant="ghost" onClick={file.retry}>{t("studio.core.retry")}</Button>}>{t(file.error)}</Banner>:null
  if(!board||!value)return error??<BusyIndicator showLabel label={t("studio.artifacts.loading")}/>
  if(focused)return <>
    <div className={controls+" border-b"}><Button size="sm" variant="ghost" onClick={close}><ArrowLeft/>{t("studio.artifacts.backBoard")}</Button><span className="ms-auto tabular-nums text-[var(--ui-text-muted)]">{focused.width} × {focused.height}</span></div>
    <Page workspaceId={workspaceId} frameSize={focused} page={nameOf(focused)} send={send} compose={compose} exitFrame={close} startComment={opened?.tool==="comment"}/>
  </>
  async function action(run:()=>Promise<void>){
    if(operation==="busy")return
    status("busy")
    try{await file.flush();await run();status(undefined)}
    catch(cause){status(pageFailureKey(cause,"studio.artifacts.error"))}
  }
  async function restore(f:StudioFrame) {
    const response=await postStudioPage({action:"restorePageVersion",
      expectedWorkspaceId:workspaceId,pageId:f.pageId,version:f.previousVersion,baseVersion:f.version,requestId:newPageRequestId()})
    const result=await pageResult(response)
    if (!readPageRestoreReceipt(result, workspaceId, f.pageId, f.version, response.status)) throw Error()
    compare(undefined);file.reload();refresh()
  }
  const alert=operation && operation!=="busy"?<Banner tone="danger">{t(operation)}</Banner>:operation==="busy"?<BusyIndicator showLabel label={t("studio.artifacts.loading")}/>:null
  if(comparison&&choices.length) {
    const before=comparison==="changes"
    const rows=before&&single?.previousVersion?[{...single,version:single.previousVersion},single]:choices
    const scale=clamp(Math.min((size.width-36-16*rows.length)/rows.length/Math.max(...rows.map(f=>f.width)),
      (size.height-88)/Math.max(...rows.map(f=>f.height))),.01,1)
    return <>
      <div className={controls+" border-b"}><Button size="sm" variant="ghost" onClick={()=>compare(undefined)}><ArrowLeft/>{t("studio.artifacts.backBoard")}</Button></div>
      {alert}
      <div className="flex min-h-0 flex-1 items-center justify-center gap-4 overflow-auto bg-[var(--ui-bg-muted)] p-3">
        {rows.map(f=><div key={f.pageId+":"+f.version} className="flex shrink-0 flex-col items-center gap-2 text-platform-caption">
          <strong>{f.name} · {t("studio.core.aboutVersion",{version:f.version})}</strong>
          <div className="overflow-hidden rounded-cv-control bg-[var(--ui-bg-surface)] shadow-sm" style={{width:f.width*scale,height:f.height*scale}}>
            <div className="flex flex-col" style={{width:f.width,height:f.height,transform:"scale("+scale+")",transformOrigin:"top left"}}>
              <Page workspaceId={workspaceId} page={nameOf(f)} inline pinnedVersion={f.version}/>
            </div>
          </div>
          {!before?<Button size="sm" variant="outline" data-testid="choose-frame" onClick={()=>{change({...board,chosen:f.pageId});compare(undefined);select([f.pageId])}}>
            <Check/>{t("studio.artifacts.chooseFrame")}</Button>:single&&f.version===single.previousVersion?
            <Button size="sm" variant="outline" data-testid="frame-restore" onClick={()=>void action(()=>restore(single))}><RotateCcw/>{t("studio.artifacts.restoreVersion")}</Button>:<span className="h-8"/>}
        </div>)}
      </div>
    </>
  }
  return <div data-testid="studio-board" className="flex min-h-0 flex-1 flex-col text-[var(--ui-text-primary)]">
    {error}{alert}
    <div className={controls+" border-b"}>
      <DropdownMenu><DropdownMenuTrigger asChild><Button variant="outline" size="sm" aria-label={t("studio.artifacts.addFrame")}><Plus/>{t("studio.artifacts.addFrame")}</Button></DropdownMenuTrigger>
        <DropdownMenuContent onCloseAutoFocus={event=>{
          const id=focusNote.current
          focusNote.current=null
          if(!id)return
          const input=area.current?.querySelector<HTMLTextAreaElement>(`textarea[data-board-note="${CSS.escape(id)}"]`)
          if(input){event.preventDefault();input.focus({preventScroll:true})}
        }}>{(Object.keys(sizes) as Array<keyof typeof sizes>).map(key=>
          <DropdownMenuItem key={key} onSelect={()=>key==="freeSize"?editSize(true):add(t(`studio.artifacts.${key}`),sizes[key][0],sizes[key][1])}>
            {sizeIcons[key]}{t(`studio.artifacts.${key}`)} {key==="freeSize"?"":sizes[key].join(" × ")}</DropdownMenuItem>)}
          <DropdownMenuItem disabled={file.busy||board.notes.length>=100} onSelect={()=>addNote("note")}><MessageSquare/>{t("studio.artifacts.addNote")}</DropdownMenuItem>
          <DropdownMenuItem disabled={file.busy||board.notes.length>=100} onSelect={()=>addNote("heading")}><List/>{t("studio.artifacts.groupTitle")}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {frames.length>1&&icon(t("studio.artifacts.tidyBoard"),<LayoutGrid/>,()=>{
        const next={...board,frames:tidy(frames,Math.max(1300,Math.sqrt(frames.reduce((sum,f)=>sum+f.width*f.height,0))*1.5))}
        change(next);fitAll(next)
      })}
      {file.canUndo&&icon(t("studio.artifacts.undoEdit"),<RotateCcw/>,()=>undo())}
      {file.canRedo&&icon(t("studio.artifacts.redoEdit"),<RotateCw/>,()=>undo(true))}
      {file.versions.length>1&&<DropdownMenu><DropdownMenuTrigger asChild><Button variant="ghost" size="icon" aria-label={t("studio.artifacts.boardHistory")}><History/></Button></DropdownMenuTrigger>
        <DropdownMenuContent className="max-h-64 overflow-auto">{file.versions.slice().reverse().map(v=><DropdownMenuItem key={v} onSelect={()=>{void change(board,{restoreVersion:v})?.then(fitAll).catch(()=>{})}}>
          {t("studio.core.aboutVersion",{version:v})}</DropdownMenuItem>)}</DropdownMenuContent></DropdownMenu>}
      <span className="ms-auto" role="status">{file.writing?t("studio.artifacts.autosaving"):""}</span>
      {frames.length>0&&<DropdownMenu><DropdownMenuTrigger asChild><Button size="icon" variant="ghost" data-testid="board-export" aria-label={t("studio.artifacts.more")}><Download/></Button></DropdownMenuTrigger>
        <DropdownMenuContent>
          {single&&<DropdownMenuItem data-testid="frame-png" onSelect={()=>void action(()=>exportBoard(workspaceId,board,"png",single))}><FileImage/>{t("studio.artifacts.exportPng")}</DropdownMenuItem>}
          <DropdownMenuItem data-testid="board-pdf" onSelect={()=>void action(()=>exportBoard(workspaceId,board,"pdf"))}><FileText/>{t("studio.artifacts.exportPdf")}</DropdownMenuItem>
          <DropdownMenuItem data-testid="board-zip" onSelect={()=>void action(()=>exportBoard(workspaceId,board,"zip"))}><FileArchive/>{t("studio.artifacts.exportZip")}</DropdownMenuItem>
        </DropdownMenuContent></DropdownMenu>}
      {icon(t("studio.artifacts.zoomOut"),<ZoomOut/>,()=>zoom(.8))}
      <Button variant="ghost" size="sm" className="tabular-nums" onClick={()=>fitAll()} title={t("studio.artifacts.fitBoard")}>{Math.round(view.zoom*100)}%</Button>
      {icon(t("studio.artifacts.zoomIn"),<ZoomIn/>,()=>zoom(1.25))}
      {icon(t("studio.artifacts.fitBoard"),<Maximize/>,()=>fitAll())}
    </div>
    {custom.editing&&<form className={controls} onSubmit={e=>{e.preventDefault();add(t("studio.artifacts.freeSize"),customSize[0],customSize[1])}}>
      {customSize.map((n,i)=><Input key={i} type="number" min={96} max={16384} className="w-24" required value={n} onChange={e=>setCustom({editing:true,size:customSize.map((v,j)=>j===i?Number(e.target.value):v)})}/>)}
      <Button size="sm" type="submit">{t("studio.artifacts.addFrame")}</Button>
      <Button size="sm" type="button" variant="ghost" onClick={()=>editSize(false)}>{t("studio.core.cancel")}</Button>
    </form>}

    <div data-testid="board-viewport" data-own-wheel-zoom tabIndex={0} ref={area} className="cv-board-canvas relative min-h-0 flex-1 touch-none select-none overflow-hidden bg-[var(--ui-bg-muted)] outline-none"
      style={{backgroundPosition:view.x+"px "+view.y+"px"}}
      onPointerDown={e=>start(e)}>
      {!frames.length&&<p className="absolute inset-0 grid place-items-center text-platform-body text-[var(--ui-text-muted)]">{t("studio.artifacts.boardEmpty")}</p>}
      {frames.map(f=>{
        const active=selected.includes(f.pageId),live=shown.includes(f)
        const w=f.width*view.zoom,h=f.height*view.zoom
        return <div key={f.pageId} data-testid="board-frame" data-selected={active} role="button" aria-label={f.name} aria-pressed={active} tabIndex={0}
          className={"absolute cursor-move cv-board-frame bg-[var(--ui-bg-surface)] shadow-sm "+(active?"ring-2 ring-[var(--ui-brand-accent)]":"ring-1 ring-[var(--ui-border-subtle)]")}
          style={{left:view.x+f.x*view.zoom,top:view.y+f.y*view.zoom,width:w,height:h}}
          onPointerDown={e=>{e.stopPropagation();start(e,f)}}
          onKeyDown={e=>{if(e.key==="Enter")open(f.pageId)}}
          onDoubleClick={()=>open(f.pageId)}>
          <div className="absolute bottom-full start-0 mb-1 flex h-6 w-full items-center gap-1 text-platform-caption text-[var(--ui-text-muted)]">
            {f.agentChanged&&<span title={t("studio.artifacts.changedFrame")} className="size-2 shrink-0 rounded-full bg-[var(--ui-brand-accent)]"/>}
            {f.pageId===board.chosen&&<span className="inline-flex items-center gap-1 font-semibold text-[var(--ui-brand-accent)]"><Check className="size-3"/>{t("studio.artifacts.chosenFrame")}</span>}
            {f.locked&&<Pin className="size-3"/>}
            {renaming===f.pageId?<Input autoFocus maxLength={160} className="h-6" defaultValue={f.name}
              onBlur={e=>{rename(undefined);const name=e.target.value.trim();if(name&&name!==f.name)change({...board,frames:frames.map(row=>row===f?{...row,name}:row)})}}
              onKeyDown={e=>{e.stopPropagation();if(e.key==="Escape")rename(undefined);if(e.key==="Enter")e.currentTarget.blur()}}/>:
              <span className="truncate font-medium" onDoubleClick={e=>{e.stopPropagation();rename(f.pageId)}}>{f.name}</span>}
            {active&&w>160&&<span className="ms-auto tabular-nums">{f.width} × {f.height}</span>}
          </div>
          <div inert className="pointer-events-none absolute inset-0 overflow-hidden cv-board-frame">
            {live?<div style={{width:f.width,height:f.height,transform:"scale("+view.zoom+")",transformOrigin:"top left"}} className="flex flex-col">
              <Page key={f.pageId+":"+f.version} inline page={nameOf(f)} workspaceId={workspaceId}/>
            </div>:<span className="truncate text-platform-caption">{f.name}</span>}
          </div>
          {active&&!f.locked&&frameEdges.map(edge=>{
            const side=edge.length===1
            const horizontal=edge==="n"||edge==="s"
            return <span key={edge} data-testid={edge==="se"?"board-resize":undefined} data-resize-edge={edge}
              className="cv-frame-handle cv-board-handle ui-hover-surface [--cv-surface-hover:transparent] [--cv-hover-surface-ink:var(--ui-brand-accent)] absolute grid touch-none place-items-center text-[var(--ui-bg-surface)]"
              onDoubleClick={e=>e.stopPropagation()} onPointerDown={e=>{e.stopPropagation();start(e,f,edge)}}>
              <span className={"cv-frame-grip border-2 border-[var(--ui-brand-accent)] bg-current shadow-xs "+
                (!side?"size-3":horizontal?"h-2 w-5":"h-5 w-2")}/>
            </span>
          })}
        </div>
      })}
      {value.notes.map(n=><div key={n.id} style={{left:view.x+n.x*view.zoom,top:view.y+n.y*view.zoom,width:208,height:112}}
        className={"absolute flex cursor-move flex-col rounded-cv-control p-2 "+(n.kind==="heading"?"text-platform-body font-semibold":"bg-amber-100 text-platform-caption text-amber-950 shadow-md")}
        onPointerDown={e=>{e.stopPropagation();start(e,undefined,false,n.id)}}>
        <div className="flex items-center justify-between"><span aria-hidden className="mx-2 h-1 w-6 rounded-full bg-current opacity-25"/>
          {icon(t("studio.artifacts.removeElement"),<Trash2/>,()=>change({...board,notes:board.notes.filter(row=>row.id!==n.id)}))}</div>
        <Textarea className="min-h-0 flex-1 resize-none overflow-auto border-0 bg-transparent text-inherit" data-board-note={n.id}
          aria-label={t(n.kind==="note"?"studio.artifacts.addNote":"studio.artifacts.groupTitle")} maxLength={2000}
          key={n.text} defaultValue={n.text} onBlur={e=>{const text=e.target.value;if(n.text!==text)change({...board,notes:board.notes.map(row=>row.id===n.id?{...row,text}:row)})}}/>
      </div>)}
      {conversationId&&!drag&&<AskBar send={send} compose={compose} workingKey={frames.map(f=>f.pageId+":"+f.version).join()}
        targetName={choices.length?choices.map(f=>f.name).join(", "):board.title}
        targets={choices.length?choices.map(f=>({key:"page" as const,address:pageAddress(f.pageId,f.version)})):[{key:"board",address:boardAddress(boardId)}]}/>}
      {drag?.guideX!==undefined&&<div className="pointer-events-none absolute inset-y-0 w-px bg-[var(--ui-brand-accent)]" style={{left:drag.guideX*view.zoom+view.x}}/>}
      {drag?.guideY!==undefined&&<div className="pointer-events-none absolute inset-x-0 h-px bg-[var(--ui-brand-accent)]" style={{top:drag.guideY*view.zoom+view.y}}/>}
    </div>
    <div className={controls+" justify-center border-t"}>
      {!selected.length&&<span className="truncate text-[var(--ui-text-muted)]">{board.title} · {frames.length}</span>}
      {(choices.length===2||choices.length===3)&&<Button size="sm" variant="outline" data-testid="compare-frames" onClick={()=>compare("variants")}>{t("studio.artifacts.compareFrames")}</Button>}
      {single?.agentChanged&&single.previousVersion&&<Button size="sm" variant="outline" data-testid="frame-changes" onClick={()=>compare("changes")}>{t("studio.artifacts.compareVersions")}</Button>}
      {single&&<>
        {icon(t("studio.artifacts.edit"),<Maximize/>,()=>open(single.pageId))}
        {icon(t("studio.artifacts.comment"),<MessageSquare/>,()=>open(single.pageId,"comment"))}
        {icon(t("studio.artifacts.renameFrame"),<Pencil/>,()=>rename(single.pageId))}
        {icon(t(single.locked?"studio.artifacts.unlockFrame":"studio.artifacts.lockFrame"),single.locked?<PinOff/>:<Pin/>,()=>change({...board,frames:frames.map(f=>f===single?{...f,locked:!f.locked}:f)}))}
        {frames.length<50&&icon(t("studio.artifacts.duplicateFrame"),<Copy/>,duplicate)}
      </>}
      {frames.length>=50&&<span>{t("studio.artifacts.boardLimit")}</span>}
      {frames.some(f=>!f.locked&&selected.includes(f.pageId))&&icon(t("studio.artifacts.removeElement"),<Trash2/>,remove)}
    </div>
  </div>
}
