import { MixError } from "../../../../../lib/desktop/video/error.ts"
import { inherit } from "../layerState.ts"
import { init, type MixHistory, type MixPlatform } from "../../../../../lib/desktop/video/model.ts"
import { maxSegments, maxSteps, type Segment } from "../../../../../lib/desktop/video/timeline.ts"
import { maxSourceBytes } from "../../../../../lib/desktop/video/renderPlan.ts"
import { draw, seek } from "../player.ts"
import { encodeMovie,prepareAudio } from "../encode.ts"
import { analyze, type ClipAnalysis } from "./analyze.ts"
import { maxClipSeconds, ClipMediaError } from "./activity.ts"
import { decodeAudio } from "./decodeAudio.ts"
import { openSequence, type Sequence } from "./sequence.ts"
import { attachOriginals, collectOriginals, originalBytes, originals, proxyDelay, proxyTime } from "./originals.ts"

export type SourcePart={file:File;ms:number;width:number;height:number;poster:string;audio:boolean;photo:boolean}
export type Extend={history:MixHistory;platform:MixPlatform;marker:number}
export const still=(file:File)=>/\.(?:png|jpe?g|webp)$/iu.test(file.name)
export function videoPart(file:File,info:ClipAnalysis):SourcePart {
  if(info.audio==="unknown")throw new MixError("audio_unverified")
  return {file,ms:Math.round(info.duration*1000),width:info.width,height:info.height,
    poster:info.thumbnails[0]?.url??"",audio:info.audio==="decoded",photo:false}
}
async function bitmap(file:File,signal:AbortSignal){
  const bytes=new Uint8Array(await file.slice(0,12).arrayBuffer())
  const tag=new TextDecoder().decode(bytes)
  if(!(bytes[0]===137&&tag.slice(1,4)==="PNG"||bytes[0]===255&&bytes[1]===216&&bytes[2]===255||
       tag.startsWith("RIFF")&&tag.endsWith("WEBP")))throw new MixError("image_type")
  signal.throwIfAborted()
  const image=await createImageBitmap(file)
  if(signal.aborted||image.width*image.height>48_000_000){image.close();throw new MixError("image_size")}
  return image
}
export async function inspect(file:File,signal:AbortSignal):Promise<SourcePart>{
  if(!still(file))return videoPart(file,await analyze(file,signal))
  const image=await bitmap(file,signal)
  try {
    const {width,height}=image
    const c=document.createElement("canvas")
    c.width=Math.max(1,Math.round(240*width/Math.max(width,height)))
    c.height=Math.max(1,Math.round(240*height/Math.max(width,height)))
    c.getContext("2d")!.drawImage(image,0,0,c.width,c.height)
    return {file,ms:3000,width,height,poster:c.toDataURL("image/png"),photo:true,audio:false}
  }finally{image.close()}
}

// PCM is laid out on the original timeline. Silent clips and photos occupy their
// full span. Never silently omit a track if decoding fails.
async function soundtrack(parts:SourcePart[],ms:number,signal:AbortSignal){
  if(!parts.some(p=>p.audio))return
  const length=ms*48, channels=[new Float32Array(length),new Float32Array(length)]
  let offset=0
  for(const p of parts){
    if(p.audio){
      const sound=await decodeAudio(p.file,signal,48000,p.ms/1000)
      if(!sound.length||sound.sampleRate!==48000||sound.numberOfChannels>2)throw new MixError("audio_unverified")
      for(const [ch,target] of channels.entries()){
        target.set(sound.getChannelData(Math.min(ch,sound.numberOfChannels-1)).subarray(0,p.ms*48),offset)
      }
    }
    offset+=p.ms*48
  }
  return {length,highest:1,sampleRate:48000,numberOfChannels:2,
    write(start:number,out:Float32Array[]){out.forEach((v,i)=>v.set(channels[i].subarray(start,start+v.length))) }}
}

export async function reader(p:Pick<SourcePart,"photo"|"file">,signal:AbortSignal){
  if(p.photo){
    const pic=await bitmap(p.file,signal)
    try{
      const frame=new VideoFrame(pic,{timestamp:0})
      return {at:async (_ms:number)=>frame,close:()=>frame.close()}
    }finally{pic.close()}
  }
  let sequence:Sequence
  try{
    sequence=await openSequence(p.file,signal)
  }catch{
    signal.throwIfAborted()
    const video=document.createElement("video"), url=URL.createObjectURL(p.file)
    video.preload="auto";video.muted=true;video.playsInline=true;video.src=url
    return {at:async(ms:number)=>{await seek(video,proxyTime(originals(p.file),ms),signal);return video},
      close:()=>{video.removeAttribute("src");video.load();URL.revokeObjectURL(url)}}
  }
  return {at:(ms:number)=>sequence.frameAt(ms),close:()=>sequence.close()}
}

// Keep the first clip's aspect ratio when extending a project. The joined file
// is a new local source, so existing edits still address the same milliseconds.
export async function join(parts:SourcePart[],platform:MixPlatform,signal:AbortSignal,progress:(t:number)=>void){
  const ms=parts.reduce((s,p)=>s+p.ms,0)
  if(!parts.length||parts.length>maxSegments||parts.some(p=>p.ms<34)||ms>maxClipSeconds*1000)throw new ClipMediaError("duration")
  if(originalBytes(parts.map(p=>p.file))>maxSourceBytes)throw new MixError("size")
  const rows=collectOriginals(parts)
  const inputs=rows.map(p=>({...p,ms:p.outMs-p.inMs,poster:""}))
  const first=parts[0]
  const horizontal=platform==="youtube"
  const high=Math.max(...parts.map(p=>Math.max(p.width,p.height)))
  const scale=Math.min(Math.min(high,1920)/Math.max(first.width,first.height),1080/Math.min(first.width,first.height))
  const even=(n:number)=>Math.max(2,Math.round(n*scale/2)*2)
  const width=first.photo?(horizontal?1920:1080):even(first.width)
  const height=first.photo?(horizontal?1080:1920):even(first.height)
  let current:Awaited<ReturnType<typeof reader>>|undefined,index=0,start=0
  const variant={platform,mode:"fit" as const,position:0.5}
  const joined=async()=>{const mixed=await soundtrack(inputs,ms,signal);return mixed&&prepareAudio(mixed,signal)}
  try {
    const blob=await encodeMovie({ms,width,height,signal,progress,prepared:await joined(),
      async paint(canvas,t,live){
        while(t>=start+inputs[index].ms){
          current?.close();current=undefined
          start+=inputs[index++].ms
        }
        const part=inputs[index]
        if(current&&part.photo)return true
        current??=await reader(part,live)
        const frame=await current.at(Math.max(0,Math.min(t-start-proxyDelay(start),part.ms-1)))
        live.throwIfAborted()
        draw(canvas,frame,variant)
      }})
    if(blob.size>maxSourceBytes)throw new MixError("size")
    return attachOriginals(new File([blob],"Mix-"+rows.length+".mp4",{type:"video/mp4"}),rows)
  }finally{current?.close()}
}

export function assembled(parts:SourcePart[],platform:MixPlatform,label:string,prior?:Extend):MixHistory{
  let offset=0
  const segments:Segment[]=parts.map(p=>{
    const startMs=offset
    offset+=p.ms
    return {id:"s"+startMs,startMs,endMs:offset}
  })
  const base=init(offset,platform)
  if(!prior)return {...base,present:{...base.present,segments}}
  const h=prior.history
  if(h.sourceDurationMs!==parts[0].ms||h.present.segments.length+parts.length-1>maxSegments)throw new MixError("segments")
  const present={...h.present,segments:[...h.present.segments,...segments.slice(1)]}
  inherit(h.present,present)
  return {...base,revision:h.revision+1,present,
    past:[...h.past,h.present].slice(-maxSteps),pastLabels:[...h.pastLabels,label].slice(-maxSteps)}
}
