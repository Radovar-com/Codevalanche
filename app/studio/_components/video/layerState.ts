import type { MixHistory, Montage } from "../../../../lib/desktop/video/model.ts"
import { maxSteps } from "../../../../lib/desktop/video/timeline.ts"
import { maxSourceBytes, localTime, locate } from "../../../../lib/desktop/video/renderPlan.ts"
import { MixError } from "../../../../lib/desktop/video/error.ts"
import { direction, inheritDirection, validateDirection, type SceneDirection } from "./direction.ts"

type Blend="source-over"|"screen"|"multiply"|"overlay"|"lighten"|"darken"
export const filters=["mono","warm","vivid","vignette","black","white"] as const
export type LayerFilter=typeof filters[number]
export type Layer={
  /** Existing projects use stacked multipliers. New level instructions set the bus level. */
  levelMode?:"set"
  protected?:boolean
  follow?:boolean
  id:string; kind:"video"|"image"|"audio"|"title"|"effect"|"level"; rate?:number;effect?:LayerFilter;target?:string; file?:File; sound:boolean; text:string
  start:number; offset:number; length:number; limit:number
  x:number;y:number;scale:number; opacity:number; blend:Blend
  gain:number;fadeIn:number;fadeOut:number;hidden:boolean; muted:boolean
}
export const blends:Blend[]=["source-over","screen","multiply","overlay","lighten","darken"]
const table=new WeakMap<Montage,Layer[]>()
type ReviewStep={id:string;kind:"apply"|"remove"}
export const reviewSteps=new WeakMap<Montage,ReviewStep>()
const empty:Layer[]=[]
export const visual=(a:Layer)=>a.kind!=="audio"&&a.kind!=="level"
export const speed=(a:Layer)=>(a.rate??100)/100
// Whole numbers until the last step: 63 ms at 90% are 70 ms, not 69.99.
export const room=(a:Layer)=>Math.floor((a.limit-a.offset)*100/(a.rate??100))
// Rounded down, so the part after the cut never asks for more than its file has.
export const advance=(a:Layer,by:number)=>a.offset+Math.floor(by*(a.rate??100)/100)
export const fits=(a:Layer)=>a.length>=34&&a.length<=room(a)&&a.start+a.length<=300000
export function levelAt(stack:Layer[],target:string,time:number){
  let factor=1
  for(const a of stack)if(a.kind==="level"&&a.target===target&&!a.muted){
    const weight=opacityAt(a,time)
    if(a.levelMode==="set")factor+=(a.gain/100-factor)*weight
    else factor*=1+(a.gain/100-1)*weight
  }
  return factor
}
/** The volume changes of a sound go along with it when it moves to another track. */
export const retarget=(stack:Layer[],from:string,to:string)=>stack.map(a=>a.kind==="level"&&a.target===from?{...a,target:to}:a)
export function cutLayer(stack:Layer[],source:Layer,at:number,newId:(from:Layer)=>string=()=>crypto.randomUUID()){
  const n=at-source.start
  const left={...source,length:n,fadeOut:0}
  const right={...source,id:newId(source),start:at,length:source.length-n,
    offset:source.file&&source.kind!=="image"?advance(source,n):source.offset,fadeIn:0}
  const list=stack.flatMap(a=>{
    if(a.id===source.id)return [left,right]
    if(a.kind!=="level"||a.target!==source.id||a.start+a.length<=at)return a
    const later={...a,target:right.id}
    return a.start>=at?later:[a,{...later,id:newId(a)}]
  })
  return {list,right}
}
export function adjustSpeed(a:Layer,rate:number,total:number){
  const next={...a,rate}
  next.length=Math.min(total-a.start,room(next),Math.round(a.length*speed(a)/speed(next)))
  return next
}
export function transition(total:number,point:number,style:LayerFilter,label:string){
  const a=makeLayer(total,0,label)
  const half=Math.min(500,Math.round(point),total-Math.round(point))
  const center=half>=34
  const length=center?2*half:Math.min(800,total)
  return {...a,kind:"effect" as const,effect:style,start:center?Math.round(point)-half:point<total/2?0:total-length,
    length,fadeIn:center?half:point<total/2?0:length,fadeOut:center?half:point<total/2?length:0}
}
export const layers=(m:Montage)=>table.get(m)??empty
export function inherit(from:Montage,to:Montage){
  if(!table.has(from)||table.has(to))return
  inheritDirection(from,to)
  if(from.segments===to.segments){table.set(to,layers(from));return}
  // The assembly gives each occurrence its own half-open source interval.
  // Never identify a shot by file name or by its current position in the cut.
  table.set(to,layers(from).map(a=>{
    if(!a.follow)return a
    const start=localTime(to,locate(from,a.start).sourceMs)
    if(start===null||start+a.length>300000)return {...a,hidden:true,follow:false}
    return start===a.start?a:{...a,start}
  }))
}
export function opacityAt(a:Layer,t:number){
  const u=t-a.start
  return u<0||u>=a.length?0:Math.min(1,a.fadeIn?u/a.fadeIn:1,a.fadeOut?(a.length-u)/a.fadeOut:1)
}
export function makeLayer(total:number,time:number,text:string):Layer{
  const start=time+100<=total?Math.round(time):0
  return {id:crypto.randomUUID(),kind:"title",text,sound:false,start,offset:0,length:Math.min(3000,total-start),
    limit:300000,x:50,y:50,scale:70,opacity:100,blend:"source-over",gain:100,fadeIn:0,fadeOut:0,hidden:false,muted:false}
}
export const levelCache=new WeakMap<File,number[]>()
function check(ok:unknown):asserts ok {if(!ok)throw new MixError("layer_invalid")}
const versions=(h:MixHistory)=>[...h.past,h.present,...h.future]
export function pack(h:MixHistory){
  const all=versions(h)
  if(!all.some(m=>layers(m).length||direction.has(m)))return
  const files:File[]=[]
  const states=all.map(m=>layers(m).map(({file,...rest})=>{
    if(file&&!files.includes(file))files.push(file)
    return {...rest,ref:file?files.indexOf(file):-1}
  }))
  const steps=all.map(m=>reviewSteps.get(m)??null)
  const stories=all.map(m=>direction.get(m)??null)
  const data={version:1,files,states,waves:files.map(f=>levelCache.get(f)??null),
    ...(stories.some(Boolean)?{stories}:{}),
    ...(steps.some(Boolean)?{steps}:{})}
  validate(h,data)
  return data
}
type Bundle={stories?:(SceneDirection|null)[];steps?:(ReviewStep|null)[];waves?:(number[]|null)[];version:number;files:File[];states:(Omit<Layer,"file">&{ref:number})[][]}
function validate(h:MixHistory,data:Bundle){
  const {files,states}=data
  check(data.version===1&&Array.isArray(files)&&Array.isArray(states)&&states.length===versions(h).length)
  if(data.stories!==undefined){
    check(Array.isArray(data.stories)&&data.stories.length===states.length)
    for(const story of new Set(data.stories))if(story!==null)validateDirection(story)
  }
  if(data.steps!==undefined)check(Array.isArray(data.steps)&&data.steps.length===states.length&&
    data.steps.every(step=>step===null||(["apply","remove"].includes(step.kind)&&typeof step.id==="string"&&/^[a-f0-9-]{36}$/i.test(step.id))))
  check(files.length<=128&&files.every(f=>f instanceof File&&f.size>0)&&files.reduce((s,f)=>s+f.size,0)<=maxSourceBytes)
  return states.map(state=>{
    check(Array.isArray(state)&&state.length<=16&&new Set(state.map(a=>a.id)).size===state.length)
    check(state.filter(a=>a.kind==="video").length<=4&&state.filter(a=>a.kind==="image").length<=6)
    check(state.reduce((n,a)=>n+(a.sound?a.limit:0),0)<=600000)
    return state.map(({ref,...a})=>{
      const file=files[ref]
      check(typeof a.id==="string"&&/^[a-f0-9-]{36}$/i.test(a.id)&&["image","video","audio","title","effect","level"].includes(a.kind))
      check(Number.isInteger(ref)&&(["effect","level","title"].includes(a.kind)?ref===-1:!!file))
      check(typeof a.text==="string"&&a.text.length<=120&&blends.includes(a.blend))
      check([a.hidden,a.sound,a.muted].every(b=>typeof b==="boolean"))
      for(const value of [a.start,a.offset,a.length,a.limit,a.fadeIn,a.fadeOut])check(Number.isSafeInteger(value)&&value>=0&&value<=300000)
      check(a.rate===undefined||Number.isInteger(a.rate)&&a.rate>=50&&a.rate<=200)
      check(a.kind!=="effect"||a.effect&&filters.includes(a.effect))
      check(a.kind!=="level"||typeof a.target==="string"&&a.target.length<=36)
      check(a.levelMode===undefined||a.kind==="level"&&a.levelMode==="set")
      check(a.protected===undefined||typeof a.protected==="boolean")
      check(a.follow===undefined||typeof a.follow==="boolean"&&(a.kind==="title"||a.kind==="image"))
      check(fits(a))
      for(const value of [a.x,a.y,a.opacity,a.gain,a.scale])check(Number.isFinite(value)&&value>=0&&value<=200)
      check(a.opacity<=100&&a.x<=100&&a.y<=100&&a.scale>=5)
      return {...a,file}
    })
  })
}
export function unpack(h:MixHistory,data:unknown){
  if(data===undefined)return
  const rows=validate(h,data as Bundle)
  const record=data as Bundle
  record.files.forEach((f,i)=>{
    const wave=record.waves?.[i]
    if(Array.isArray(wave)&&wave.length<=500&&wave.every(v=>Number.isFinite(v)&&v>=0))levelCache.set(f,wave)
  })
  versions(h).forEach((m,i)=>{
    table.set(m,rows[i])
    const step=record.steps?.[i]
    if(step)reviewSteps.set(m,step)
    const story=record.stories?.[i]
    // Projects saved before 1.1.93 also carry a rate that nothing reads any more.
    if(story){delete (story as {rate?:number}).rate;direction.set(m,story)}
  })
}
export function place(h:MixHistory,stack:Layer[],label:string,montage:Montage=h.present):MixHistory{
  const present={...montage}
  table.set(present,stack)
  const story=direction.get(h.present)
  if(story)direction.set(present,story)
  const next={...h,present,revision:h.revision+1,future:[],futureLabels:[],
    past:[...h.past,h.present].slice(-maxSteps),pastLabels:[...h.pastLabels,label.slice(0,160)].slice(-maxSteps)}
  pack(next)
  return next
}
