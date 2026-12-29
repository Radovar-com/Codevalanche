import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Range } from "@/components/ui/range"
import { useEffect,useLayoutEffect,useRef,useState, type PointerEvent } from "react"
import { Layers,ArrowUp,ArrowDown,Eye,EyeOff,Volume2,VolumeX,Copy,Trash2,Plus,FileText,Film,Music,Image,ShieldCheck,Shield,Link2 } from "../../../../components/ui/icons/definitions"
import { filters,transition,adjustSpeed,advance,cutLayer,fits,retarget,visual,speed,room,type LayerFilter,blends, layers, levelCache, makeLayer, place, type Layer } from "./layerState.ts"
import { makeMedia } from "./layerMedia.ts"
import { duration,type MixHistory } from "../../../../lib/desktop/video/model.ts"
import { maxSourceBytes } from "../../../../lib/desktop/video/renderPlan.ts"
import { clock } from "./player.ts"
import { measure } from "./measure.ts"
import { Choice,Glyph,inUnit,type Words } from "./ui.tsx"
import "./layerCut.css"

const filterNames={mono:"mix.layers.mono",vivid:"mix.layers.vivid",warm:"mix.layers.warm",vignette:"mix.layers.vignette",
  black:"mix.layers.toBlack",white:"mix.layers.toWhite"} as const
type Block={h:MixHistory;time:number;l:Words;disabled:boolean;seek:(n:number)=>void;select:()=>void;
  change:(h:MixHistory,label:string)=>void;busy:(v:boolean)=>void;ready:()=>boolean}
const clamp=(v:number,lo:number,hi:number)=>Math.max(lo,Math.min(hi,Math.round(v)))
const name=(a:Layer)=>a.file?.name??a.text
const titleText=(value:string,l:Words)=>value.trim()||l("mix.layers.title")
const icon=(a:Layer)=>a.kind==="effect"?Layers:a.kind==="level"?Volume2:a.kind==="audio"?Music:a.kind==="image"?Image:a.kind==="title"?FileText:Film
export function useLayerTools({h,time,l,disabled,seek,select,change,busy,ready}:Block){
  const original=layers(h.present)
  const [picked,pick]=useState("")
  const [scratch,preview]=useState<{base:Layer[],value:Layer}|null>(null)
  const [error,warn]=useState("")
  const loading=useRef<AbortController|null>(null)
  const [filename,fileLabel]=useState("")
  const total=duration(h.present)
  const stack=scratch&&scratch.base===original?original.map(a=>a.id===scratch.value.id?scratch.value:a):original
  const active=stack.find(a=>a.id===picked)??stack.at(-1)
  // Escape and page replacement can unmount the title field without a blur.
  // Preserve the text as one undoable edit, never a transient drag or slider.
  const title=scratch?.base===original&&scratch.value.kind==="title"?scratch.value:null
  const text=title?titleText(title.text,l):""
  const pendingTitle=!!title&&original.some(a=>a.id===title.id&&a.text!==text)
  function withTitle(history:MixHistory){
    if(!title||!pendingTitle)return history
    const stack=layers(history.present)
    if(!stack.some(a=>a.id===title.id&&a.kind==="title"&&a.text!==text))return history
    return place(history,stack.map(a=>a.id===title.id?{...a,text}:a),l("mix.layers.edit")+" · "+text)
  }
  useEffect(()=>()=>{loading.current?.abort()},[])
  useLayoutEffect(()=>{preview(null);warn("")},[original])
  function focus(a:Layer,jump=true){
    if(disabled)return
    pick(a.id);select()
    if(jump)seek(a.start<total?a.start+Math.min(500,Math.floor(Math.min(a.length,total-a.start)/2)):total)
  }
  // A title changes neither the caption's source interval nor its cue.
  // Commit it independently so a pending caption cannot discard the title on blur.
  function commitTitle(){
    if(disabled)return
    if(!pendingTitle){preview(null);return}
    try{change(withTitle(h),l("mix.layers.edit")+" · "+text)}
    catch{warn(l("mix.workbench.invalidEdit"))}
  }
  function finish(list:Layer[],label:string,target?:Layer){
    preview(null)
    if(disabled||!ready())return
    try{
      const next=place(h,list,label)
      change(next,label)
      if(target)focus(target)
    }catch{warn(l(list.every(fits)?"mix.layers.full":"mix.workbench.invalidEdit"))}
  }
  function update(a:Layer,commit=true){
    if(disabled)return
    if(!commit){preview({base:original,value:a});return}
    const before=original.find(x=>x.id===a.id)
    if(!before||Object.keys(a).every(k=>a[k as keyof Layer]===before[k as keyof Layer])){preview(null);return}
    finish(original.map(x=>x.id===a.id?a:x),l("mix.layers.edit")+" · "+name(a))
  }
  function fx(style:LayerFilter){
    const cuts=[0,...h.present.segments.map(s=>s.endMs-s.startMs)]
    for(let i=1;i<cuts.length;i++)cuts[i]+=cuts[i-1]
    const point=cuts.reduce((best,n)=>Math.abs(n-time)<Math.abs(best-time)?n:best)
    const a=style==="black"||style==="white"?transition(total,point,style,l(filterNames[style])):
      {...makeLayer(total,time,l(filterNames[style])),kind:"effect" as const,effect:style}
    finish([...original,a],l(filterNames[style]),a)
  }
  function addTitle(){
    const a=makeLayer(total,time,l("mix.layers.title"))
    finish([...original,a],l("mix.layers.title"),a)
  }
  async function add(files:File[]){
    if(!files.length||loading.current||disabled||!ready())return
    if(original.length+files.length>16||files.reduce((n,f)=>n+f.size,0)>maxSourceBytes){
      warn(l("mix.layers.full"));return
    }
    const task=new AbortController()
    loading.current=task;busy(true);warn("")
    let current=""
    try{
      const next=original.slice()
      for(const file of files){
        current=file.name;fileLabel(current)
        next.push(await makeMedia(file,total,time,task.signal))
        task.signal.throwIfAborted()
      }
      finish(next,l("mix.pieces.add")+" · "+files.length,next.at(-1))
    }catch{if(!task.signal.aborted)warn(current+" · "+l("mix.batch.unreadable"))}
    finally{loading.current=null;fileLabel("");busy(false)}
  }
  function adjust(a:Layer,delta:number,edge:"from"|"to"|"move"){
    if(edge==="move")return {...a,start:clamp(a.start+delta,0,Math.max(0,total-a.length))}
    if(edge==="from"){
      const d=clamp(delta,Math.max(-a.start,a.file&&a.kind!=="image"?-Math.floor(a.offset/speed(a)):-a.start),a.length-34)
      return {...a,start:a.start+d,offset:a.kind==="image"||!a.file?0:advance(a,d),length:a.length-d}
    }
    return {...a,length:clamp(a.length+delta,34,Math.min(total-a.start,room(a)))}
  }
  function split(){
    if(!active)return
    const n=Math.round(time)-active.start
    if(n<34||active.length-n<34)return
    const {list,right}=cutLayer(original,active,active.start+n)
    finish(list,l("mix.workbench.split"),right)
  }
  function remove(a:Layer){
    const same=original.filter(b=>visual(a)===visual(b)),index=same.indexOf(a)
    const rest=original.filter(x=>a.id!==x.id&&x.target!==a.id)
    finish(rest,l("mix.pieces.remove"),same[index-1]??same[index+1]??rest.at(-1))
  }
  return {active,picked,stack,original,disabled,total,time,l,focus,update,finish,adjust,add,addTitle,fx,split,remove,pendingTitle,withTitle,commitTitle,
    error,filename,cancel:()=>loading.current?.abort(),reset:()=>preview(null)}
}
export type LayerTools=ReturnType<typeof useLayerTools>
export {Layers}
function Wave({layer:a}:{layer:Layer}){
  const values=a.file&&levelCache.get(a.file)
  if(!values)return null
  return <svg aria-hidden="true" preserveAspectRatio="none" viewBox={a.offset/a.limit*values.length+" 0 "+a.length*speed(a)/a.limit*values.length+" 20"}>
    <path d={values.map((p,i)=>{const v=Math.min(9,Math.ceil(p*10));return "M"+i+" "+(10-v)+"v"+(2*v+1)}).join("")} stroke="currentColor" strokeWidth=".8"/></svg>
}
function Lane({tools:t,a,n,selected}:{tools:LayerTools;a:Layer;n:string;selected:boolean}){
  const drag=useRef<{a:Layer;x:number;mode:"from"|"to"|"move";width:number;last?:Layer}|null>(null)
  const row=useRef<HTMLDivElement>(null)
  const Icon=icon(a)
  const distance=(v:number)=>v*100/t.total+"%"
  const start=Math.min(t.total-1,a.start)
  const move=(e:PointerEvent<HTMLButtonElement>)=>{
    const d=drag.current
    if(!d||!e.currentTarget.hasPointerCapture(e.pointerId))return
    const dx=e.clientX-d.x
    if(!d.last&&Math.abs(dx)<3)return
    const raw=dx*t.total/d.width
    const base=d.a.start+(d.mode==="to"?d.a.length:0)
    const edges=[0,t.time,t.total,...t.original.filter(b=>b.id!==a.id).flatMap(b=>[b.start,b.start+b.length])]
    const snap=e.altKey?undefined:edges.filter(p=>Math.abs(p-base-raw)*d.width/t.total<5).sort((x,y)=>Math.abs(x-base-raw)-Math.abs(y-base-raw))[0]
    d.last=t.adjust(d.a,snap===undefined?raw:snap-base,d.mode)
    t.update(d.last,false)
  }
  useLayoutEffect(()=>{
    if(!selected)return
    const parent=row.current?.closest(".cvcut-scroll")
    if(!parent||!row.current)return
    const rect=row.current.getBoundingClientRect(),box=parent.getBoundingClientRect()
    if(rect.top<box.top+25)parent.scrollTop+=rect.top-box.top-25
    if(rect.bottom>box.bottom)parent.scrollTop+=rect.bottom-box.bottom
  },[selected])
  return <div className="mix-row" ref={row} data-kind={a.kind}>
    <Button variant="native" size="unstyled" type="button" className="mix-strip" data-testid="mix-strip" data-muted={visual(a)?a.hidden:a.muted}
      title={n+" · "+name(a)+" · "+clock(a.start)+" – "+clock(a.start+a.length)}
      ref={measure({"--x":distance(start),"--w":distance(Math.min(a.length,t.total-start))})}
      aria-label={n+" · "+name(a)} aria-pressed={selected} disabled={t.disabled}
      onClick={e=>{if(!e.detail)t.focus(a)}}
      onKeyDown={e=>{
        if(e.key==="Delete"){e.preventDefault();t.remove(a)}
        if(e.key!=="ArrowLeft"&&e.key!=="ArrowRight")return
        e.preventDefault();e.stopPropagation()
        t.update(t.adjust(a,(e.key==="ArrowLeft"?-1:1)*(e.shiftKey?1000:100),e.ctrlKey?"from":e.altKey?"to":"move"))
      }}
      onPointerDown={e=>{
        if(e.button||!e.isPrimary||!row.current)return
        const part=(e.target as HTMLElement).dataset.edge
        drag.current={a,x:e.clientX,width:row.current.getBoundingClientRect().width,mode:part==="from"||part==="to"?part:"move"}
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onPointerMove={move}
      onPointerUp={()=>{
        const current=drag.current
        if(!current)return
        drag.current=null
        const next=current.last??a
        if(current.last)t.update(next)
        t.focus(next)
      }}
      onLostPointerCapture={()=>{if(drag.current)t.reset();drag.current=null}}>
      {a.kind==="audio"&&<Wave layer={a}/>}
      <i data-edge="from"/><strong>{n}</strong><Icon size="sm"/><bdi>{name(a)}</bdi>
      {a.sound&&a.muted&&<VolumeX size="sm"/>}
      {a.protected&&<ShieldCheck size="sm"/>}
      {a.follow&&<Link2 size="sm"/>}
      <em ref={measure({"--w":Math.min(100,a.fadeIn*100/a.length)+"%"})}/>
      <em ref={measure({"--w":Math.min(100,a.fadeOut*100/a.length)+"%"})}/>
      <i data-edge="to"/>
    </Button>
    <span className="mix-head" ref={measure({"--x":distance(t.time)})}/>
  </div>
}
export function Lanes({tools:t,picture,open}:{tools:LayerTools;picture:boolean;open:boolean}){
  const list=t.stack.filter(a=>visual(a)===picture)
  return (picture?list.slice().reverse():list).map((a,i)=><Lane key={a.id} selected={open&&a.id===t.active?.id}
    n={picture?"V"+(list.length+1-i):"A"+(i+2)} a={a} tools={t}/>)
}

export function LayerPanel({tools:t}:{tools:LayerTools}){
  const a=t.active,l=t.l,picker=useRef<HTMLInputElement>(null)
  const [drop,setDrop]=useState<"away"|"over">("away")
  const disabled=t.disabled
  function range(a:Layer,key:"gain"|"opacity"|"scale"|"start"|"length"|"offset"|"x"|"y"|"fadeIn"|"fadeOut",label:string,min:number,max:number,unit="%",inactive=false){
    const value=a[key]
    return <label className="mix-adjust"><span>{label}</span>
      <Range dir="ltr" data-testid={"mix-"+key} min={min} max={Math.max(min,max)} step={1} value={value}
        disabled={disabled||inactive||min>=max}
        onChange={e=>{
          const value=+e.target.value
          const changed={...a,[key]:value}
          if(key==="gain"&&a.kind==="level")changed.text=a.text.split(" · ")[0]+" · "+value+"%"
          t.update(changed,false)
        }}
        onPointerUp={e=>t.update({...a,[key]:+e.currentTarget.value})}
        onKeyUp={e=>t.update({...a,[key]:+e.currentTarget.value})}
        onBlur={e=>{if(!disabled)t.update({...a,[key]:+e.currentTarget.value})}}
        onPointerCancel={t.reset}/>
      <output dir="ltr">{unit==="s"?inUnit(l,value/1000,"second",2):value+unit}</output>
    </label>
  }
  function tool(label:string,icon:React.ReactNode,action:()=>void,blocked=false,id?:string){
    return <Button variant="native" size="unstyled" title={label} aria-label={label} data-testid={id} disabled={disabled||blocked} onClick={action}>{icon}</Button>
  }
  function inspector(a:Layer){
    const group=t.stack.filter(x=>visual(x)===visual(a))
    const index=group.indexOf(a)
    const Icon=icon(a)
    function reorder(dir:number){
      const other=group[index+dir]
      if(other)t.finish(t.stack.map(x=>x===other?a:x===a?other:x),l("mix.layers.edit"))
    }
    const cut=t.time-a.start
    // An overlap of two beds is a candidate for a one-click crossfade.
    const earlier=a.kind==="audio"?group.find(b=>b.start<a.start&&b.start+b.length>a.start&&
      b.start+b.length<a.start+a.length&&!b.muted&&!a.muted):undefined
    const overlap=earlier?earlier.start+earlier.length-a.start:0
    return <>
      <div className="mix-asset">
        <Icon size="md"/><bdi title={name(a)}>{name(a)}</bdi>
        {visual(a)&&tool(l(a.hidden?"mix.layers.show":"mix.layers.hide"),a.hidden?<EyeOff size="md"/>:<Eye size="md"/>,()=>t.update({...a,hidden:!a.hidden}),false,"mix-eye")}
        {(a.sound||a.kind==="level")&&tool(l(a.muted?"mix.track.unmute":"mix.track.mute"),a.muted?<VolumeX size="md"/>:<Volume2 size="md"/>,()=>t.update({...a,muted:!a.muted}),false,"mix-mute")}
      </div>
      {a.kind!=="level"&&a.kind!=="effect"&&<Button variant="native" size="unstyled" data-testid="mix-protect" disabled={disabled}
        aria-pressed={!!a.protected} onClick={()=>t.update({...a,protected:!a.protected})}>
        {a.protected?<ShieldCheck size="md"/>:<Shield size="md"/>}{l("mix.revision.protect")}
      </Button>}
      {(a.kind==="title"||a.kind==="image")&&<Button variant="native" size="unstyled" data-testid="mix-follow"
        disabled={disabled||a.start>=t.total} aria-pressed={!!a.follow} onClick={()=>t.update({...a,follow:!a.follow})}>
        <Link2 size="md"/>{l("mix.revision.follow")}
      </Button>}
      {a.kind==="title"&&<Input variant="bare" type="text" key={a.id} dir="auto" aria-label={l("mix.layers.title")} data-testid="mix-title-input" maxLength={120} value={a.text}
        disabled={disabled} onFocus={e=>e.target.select()}
        onChange={e=>t.update({...a,text:e.target.value},false)}
        onKeyDown={e=>{if(!e.nativeEvent.isComposing&&e.key==="Enter")e.currentTarget.blur()}}
        onBlur={t.commitTitle}/>}
      {a.start+a.length>t.total&&<small role="status">{l("mix.layers.outside")}</small>}
      <div className="mix-actions">
        {tool(l("mix.layers.up"),<ArrowUp size="md"/>,()=>reorder(visual(a)?1:-1),visual(a)?index===group.length-1:!index,"mix-up")}
        {tool(l("mix.layers.down"),<ArrowDown size="md"/>,()=>reorder(visual(a)?-1:1),visual(a)?!index:index===group.length-1,"mix-down")}
        {tool(l("mix.workbench.split"),<Glyph name="cut"/>,t.split,cut<34||a.length-cut<34,"mix-layer-split")}
        {tool(l("mix.layers.copy"),<Copy size="md"/>,()=>{
          const next={...a,id:crypto.randomUUID(),start:Math.min(Math.max(0,t.total-a.length),a.start+a.length)}
          t.finish([...t.stack,next],l("mix.layers.copy"),next)
        },false,"mix-copy")}
        {tool(l("mix.pieces.remove"),<Trash2 size="md"/>,()=>t.remove(a),false,"mix-delete")}
      </div>
      {earlier&&<Button variant="native" size="unstyled" className="mix-transition" data-testid="mix-cross" disabled={disabled||earlier.fadeOut===overlap&&a.fadeIn===overlap}
        onClick={()=>t.finish(t.stack.map(x=>x===earlier?{...x,fadeOut:overlap}:x===a?{...x,fadeIn:overlap}:x),l("mix.layers.crossfade"))}>
        {l("mix.layers.crossfade")} · {inUnit(l,overlap/1000,"second",2)}
      </Button>}
      {a.kind==="video"&&a.sound&&!a.muted&&<Button variant="native" size="unstyled" className="mix-transition" disabled={disabled} data-testid="mix-extract"
        onClick={()=>{
          const bed:Layer={...a,id:crypto.randomUUID(),kind:"audio",hidden:false}
          t.finish([...retarget(t.stack,a.id,bed.id).map(x=>x.id===a.id?{...x,muted:true}:x),bed],l("mix.layers.extract"),bed)
        }}><Music size="sm"/>{l("mix.layers.extract")}</Button>}
      {a.kind==="effect"&&range(a,"opacity",l("mix.layers.opacity"),0,100)}
      {a.kind==="level"&&range(a,"gain",l("mix.audio.volume"),0,200,"%",a.muted)}
      {a.kind==="audio"&&<label className="mix-mode">{l("mix.layers.speed")}
        <Choice data-testid="mix-speed" value={String(a.rate??100)} disabled={disabled}
          change={rate=>t.update(adjustSpeed(a,+rate,t.total))}
          groups={[{options:[50,75,90,100,110,125,150,175,200].map(rate=>[String(rate),rate/100+"×"])}]}/>
      </label>}
      {visual(a)&&a.kind!=="effect"&&<>
        {a.kind!=="title"&&<div className="mix-mode">
          <Button variant="native" size="unstyled" onClick={()=>t.update({...a,x:50,y:50,scale:100})} disabled={disabled} data-testid="mix-center">{l("mix.result.fullFrame")}</Button>
          <Button variant="native" size="unstyled" onClick={()=>t.update({...a,x:75,y:25,scale:40})} disabled={disabled}>{l("mix.layers.corner")}</Button>
        </div>}
        <label className="mix-mode">{l("mix.layers.blend")}
          <Choice disabled={disabled} value={a.blend} data-testid="mix-blend" change={blend=>t.update({...a,blend:blend as Layer["blend"]})}
            groups={[{options:blends.map(b=>[b,b==="source-over"?l("mix.layers.normal"):b[0].toUpperCase()+b.slice(1)])}]}/>
        </label>
        {range(a,"opacity",l("mix.layers.opacity"),0,100)}
        {range(a,"scale",l("mix.layers.size"),5,200)}
        {range(a,"x","X",0,100)}
        {range(a,"y","Y",0,100)}
      </>}
      {a.sound&&range(a,"gain",l("mix.audio.volume"),0,100,"%",a.muted)}
      {range(a,"fadeIn",l("mix.audio.fadeIn"),0,a.length,"s")}
      {range(a,"fadeOut",l("mix.audio.fadeOut"),0,a.length,"s")}
      {range(a,"start",l("mix.captions.start"),0,t.total-a.length,"s")}
      {range(a,"length",l("mix.result.duration"),34,Math.min(t.total-a.start,room(a)),"s")}
      {a.file&&a.limit>a.length*speed(a)&&a.kind!=="image"&&range(a,"offset",l("mix.layers.offset"),0,a.limit-Math.ceil(a.length*speed(a)),"s")}
      <small>{l("mix.layers.hint")}</small>
    </>
  }
  return <section className="mix-inspector" data-testid="mix-inspector" data-over={drop==="over"}
    onDragOver={e=>{if(e.dataTransfer.types.includes("Files")){e.preventDefault();e.stopPropagation();setDrop("over")}}}
    onDragLeave={e=>{if(!e.currentTarget.contains(e.relatedTarget as Node))setDrop("away")}}
    onDrop={e=>{e.preventDefault();e.stopPropagation();setDrop("away");void t.add(Array.from(e.dataTransfer.files))}}>
    <Input variant="bare" type="file" multiple hidden ref={picker} data-testid="mix-files" accept=".mp4,.mov,.webm,.png,.webp,.jpg,.jpeg,.wav,.mp3,.ogg,.m4a"
      onChange={e=>{void t.add(Array.from(e.currentTarget.files??[]));e.currentTarget.value=""}}/>
    <div className="mix-mode">
      <Button variant="native" size="unstyled" data-testid="mix-add-media" disabled={disabled} onClick={()=>picker.current?.click()}><Plus size="md"/>{l("mix.pieces.add")}</Button>
      <Choice value="" placeholder={l("mix.layers.effect")} aria-label={l("mix.layers.effect")} data-testid="mix-effect" disabled={disabled}
        change={name=>t.fx(name as LayerFilter)}
        groups={[["mix.layers.transition",filters.slice(4)] as const,["mix.layers.effect",filters.slice(0,4)] as const]
          .map(([name,list])=>({label:l(name),options:list.map(n=>[n,l(filterNames[n])] as const)}))}/>
      <Button variant="native" size="unstyled" data-testid="mix-add-title" disabled={disabled} onClick={t.addTitle}><FileText size="md"/>{l("mix.layers.title")}</Button>
    </div>
    {t.filename&&<div className="mix-asset" role="status"><bdi>{t.filename}</bdi><Button variant="native" size="unstyled" onClick={t.cancel}>{l("mix.recent.cancel")}</Button></div>}
    {t.error&&<p role="alert">{t.error}</p>}
    {a?inspector(a):<div className="mix-drop"><Layers size="lg"/><strong>{l("mix.layers.drop")}</strong></div>}
  </section>
}
