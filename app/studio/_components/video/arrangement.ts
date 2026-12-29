import { MixError } from "../../../../lib/desktop/video/error.ts"
import {duration,type MixHistory} from "../../../../lib/desktop/video/model.ts"
import {adjustSpeed,blends,filters,layers,makeLayer,place,reviewSteps,room,visual,type Layer} from "./layerState.ts"
import {clock} from "./player.ts"

// Studio chat receives ordinal track references, never media, filenames, local
// identities or text already present on screen. Every plan is tied to one base.
function tracks(h:MixHistory){
  let v=1,a=1
  return layers(h.present).map(item=>({item,ref:visual(item)?"V"+ ++v:"A"+ ++a}))
}
function briefTracks(h:MixHistory,sound:boolean){
  const summary=tracks(h).map(({item:a,ref})=>ref+" "+a.kind+" "+a.start+"–"+(a.start+a.length)+
    (a.sound?" "+(a.muted?"muted":a.gain+"%"):"")+(a.rate?" "+a.rate/100+"×":"")+(a.protected?" locked":""))
  let end=0
  const cuts=h.present.segments.slice(0,-1).map(s=>end+=s.endMs-s.startMs)
  return ["V1"+(sound?" + A1":"")+" · "+duration(h.present)+" ms"+(cuts.length?" · cuts "+cuts.slice(0,32).join(", "):""),...summary].join(" | ")
}
export function arrangementPrompt(h:MixHistory,sound:boolean){
  return [
    "Mix · "+briefTracks(h,sound),
    "Preview only. No tools or files. Reply only with JSON {\"edits\":[…]}, up to 12 items. Each needs a short reason. Use output milliseconds.",
    "Do not touch locked tracks. A level sets the percentage for its interval, not a relative multiplier.",
    "Types: title(text,from,to), fx(style,from,to), level(track,volume,from,to), adjust(track,start?,rate?,opacity?,x?,y?,scale?,fadeIn?,fadeOut?,blend?), crossfade(first,second).",
    "Each item has a type field. style: mono/warm/vivid/vignette/black/white. Track A1 is original audio. Adjust only extra tracks. Volume 0–200, rate 50–200% only for separate audio (also shifts pitch), x/y/opacity 0–100, scale 5–200, blend normal/screen/multiply/overlay/lighten/darken. Crossfade requires overlapping audio layers in time order. No invented footage, audio or metadata. Example {\"type\":\"level\",\"track\":\"A1\",\"volume\":40,\"from\":2000,\"to\":4000,\"reason\":\"Make space for the voice\"}."
  ].join("\n")
}

export { readSheet } from "./reviewSheet.ts"

export function projectSheet(h:MixHistory,sound:boolean){
  const summary=tracks(h).map(({item:a,ref})=>ref+" "+a.kind+" "+a.start/1000+"–"+(a.start+a.length)/1000+"s"+(a.protected?" locked":""))
  return [
    ["Mix",duration(h.present)/1000+"s",sound?"V1 + A1":"V1",...summary].join(" · "),
    "Suggest only the requested edits, one per line. Examples of the format:",
    "2–4s · Title · First look\n2–4s · A1 · 30%\n4–6s · Effect · mono\nA2 ↔ A3 · Crossfade"
  ].join("\n")
}

export type MixAction={label:string;reason:string;time:number;run:(list:Layer[])=>Layer[]}
const actionBase=new WeakMap<MixAction,MixHistory>()
function check(v:unknown):asserts v {if(!v)throw new MixError("arrangement_invalid")}
function number(v:unknown,min:number,max:number){
  check(typeof v==="number"&&Number.isInteger(v)&&v>=min&&v<=max)
  return v
}
function line(v:unknown,limit:number){
  check(typeof v==="string"&&v.trim()&&v.length<=limit&&!/[\p{Cc}\p{Cs}\p{Cf}]/u.test(v))
  return v.trim()
}
export function parseArrangement(text:string,h:MixHistory,hasSound:boolean):MixAction[]{
  check(text.length<=32768)
  const data=JSON.parse(text)
  check(data&&Object.keys(data).length===1&&Array.isArray(data.edits)&&data.edits.length>0&&data.edits.length<=12)
  const src=tracks(h),total=duration(h.present)
  function find(ref:unknown){
    const value=src.find(x=>x.ref===ref)
    check(value&&!value.item.protected)
    return value.item
  }
  const touched=new Set<string>()
  function reserve(a:Layer){check(!touched.has(a.id));touched.add(a.id)}
  const actions:MixAction[]=data.edits.map((op:Record<string,unknown>):MixAction=>{
    check(op&&typeof op==="object")
    const reason=line(op.reason,160)
    const keys=(allowed:string[])=>check(Object.keys(op).every(k=>["reason","type",...allowed].includes(k)))
    if(op.type==="adjust"){
      keys(["track","start","rate","x","y","scale","opacity","fadeIn","fadeOut","blend"])
      const a=find(op.track)
      check(!["level","effect"].includes(a.kind))
      reserve(a)
      let b={...a}
      const changed:string[]=[]
      if(op.start!==undefined)b.start=number(op.start,0,total-34)
      if(op.rate!==undefined){
        check(a.kind==="audio")
        b=adjustSpeed(b,number(op.rate,50,200),total)
      }
      for(const field of ["x","y","scale","opacity"] as const)if(op[field]!==undefined){
        check(visual(a))
        b[field]=number(op[field],field==="scale"?5:0,field==="scale"?200:100)
      }
      if(op.blend!==undefined){
        const mode=blends.find(x=>x===(op.blend==="normal"?"source-over":op.blend))
        check(mode&&visual(a));b.blend=mode
      }
      for(const field of ["fadeIn","fadeOut"] as const)if(op[field]!==undefined)b[field]=number(op[field],0,b.length)
      check(b.length>=34&&b.length<=room(b)&&b.length+b.start<=total)
      for(const prop of ["start","rate","x","y","scale","opacity","fadeIn","fadeOut","blend"] as const){
        if(b[prop]!==a[prop])changed.push(prop+" "+b[prop]+(["start","fadeIn","fadeOut"].includes(prop)?" ms":prop==="blend"?"":"%"))
      }
      check(changed.length)
      return {time:b.start,label:op.track+" · "+changed.join(" · "),reason,run:list=>list.map(x=>x.id===a.id?b:x)}
    }
    if(op.type==="crossfade"){
      keys(["first","second"])
      const a=find(op.first),b=find(op.second),span=a.start+a.length-b.start
      check(a.kind==="audio"&&b.kind==="audio"&&a.start<b.start&&span>=34&&span<b.length&&!a.muted&&!b.muted)
      reserve(a);reserve(b)
      return {label:op.first+" ↔ "+op.second+" · "+clock(span),time:b.start,reason,
        run:list=>list.map(x=>x.id===a.id?{...x,fadeOut:span}:x.id===b.id?{...x,fadeIn:span}:x)}
    }
    const from=number(op.from,0,total-34),to=number(op.to,from+34,total),span=to-from
    const a=makeLayer(total,from,"")
    a.start=from;a.length=span
    if(op.type==="level"){
      keys(["from","to","track","volume"])
      const source=op.track==="A1"?null:find(op.track)
      check(source?source.sound&&!source.muted&&source.start<=from&&source.start+source.length>=to:hasSound)
      a.kind="level";a.gain=number(op.volume,0,200);a.target=source?.id??"base"
      check(!source||source.gain*a.gain<=10000)
      a.levelMode="set"
      a.text=op.track+" · "+a.gain+"%"
      a.fadeIn=a.fadeOut=Math.min(100,Math.floor(span/4))
    }else if(op.type==="title"){
      keys(["from","to","text"])
      a.text=line(op.text,120);a.fadeIn=a.fadeOut=Math.min(250,Math.floor(span/4))
    }else{
      check(op.type==="fx");keys(["from","to","style"])
      const mode=filters.find(f=>f===op.style);check(mode)
      a.kind="effect";a.effect=mode;a.text=mode
      // A color correction covers [from,to). Only a dip is a transition.
      if(mode==="black"||mode==="white")a.fadeIn=a.fadeOut=Math.round(span/2)
    }
    return {time:Math.floor((from+to)/2),label:a.text+" · "+clock(from)+" – "+clock(to),reason,run:list=>{
      if(a.kind==="level"){
        const last=list.findLast(x=>x.kind==="level"&&x.target===a.target&&!x.muted&&x.start<to&&x.start+x.length>from)
        if(last?.levelMode==="set"&&last.start===from&&last.length===span&&last.gain===a.gain&&
           last.fadeIn===a.fadeIn&&last.fadeOut===a.fadeOut)return list
      }
      return [...list,a]
    }}
  })
  for(const action of actions)actionBase.set(action,h)
  return actions
}
export function perform(h:MixHistory,actions:MixAction[]){
  check(actions.every(action=>actionBase.get(action)===h))
  const current=layers(h.present)
  const next=actions.reduce((stack,action)=>action.run(stack),current)
  if(next===current)return h
  const result=place(h,next,"Mix · "+actions.map(a=>a.label).join(" / "))
  reviewSteps.set(result.present,{id:crypto.randomUUID(),kind:"apply"})
  return result
}
