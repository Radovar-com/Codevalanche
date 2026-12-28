import { MixError } from "../../../../lib/desktop/video/error.ts"
import type { Montage,MixVariant } from "../../../../lib/desktop/video/model.ts"
import { duration } from "../../../../lib/desktop/video/model.ts"
import { renderPlan,unity } from "../../../../lib/desktop/video/renderPlan.ts"
import { filmColors, playbackDemo } from "../../../../lib/desktop/video/demoMotion.ts"
import { layers,levelAt,speed,opacityAt,type Layer } from "./layerState.ts"
import { decodeSound,streamSound } from "./audio/engine.ts"
import { createLimiter,limiterStep } from "./audio/limiter.ts"
import { encodedPeak } from "./audio/encodedPeak.ts"
import { aacPcm,pcmBlock,wholePcm,type PcmSource } from "./audio/pcm.ts"
import { maxClipSeconds } from "./media/activity.ts"
import { encodeMovie,prepareAudio } from "./encode.ts"
import { reader } from "./media/join.ts"
import { locate,draw } from "./player.ts"

type FrameContext=CanvasRenderingContext2D|OffscreenCanvasRenderingContext2D
type LayerPicture=HTMLVideoElement|VideoFrame|HTMLImageElement
// Use the same line breaks for preview and export. Shrink the type only
// after wrapping. Keep long, unbroken strings inside the safe area.
function paintTitle(ctx:FrameContext,label:string,size:number,x:number,y:number){
  const w=ctx.canvas.width,h=ctx.canvas.height
  const maxWidth=.9*w
  let font=Math.max(1,size*.11)
  let lines:string[]=[]
  for(let n=0;n<20;n++){
    lines=[]
    ctx.font="650 "+font+"px Segoe UI, sans-serif"
    let line=""
    for(const word of label.trim().split(/\s+/u)){
      const part=line?line+" "+word:word
      if(ctx.measureText(part).width<=maxWidth){line=part;continue}
      if(line)lines.push(line)
      line=word
      if(ctx.measureText(word).width>maxWidth){
        line=""
        for(const glyph of new Intl.Segmenter(undefined,{granularity:"grapheme"}).segment(word)){
          if(line&&ctx.measureText(line+glyph.segment).width>maxWidth){lines.push(line);line=""}
          line+=glyph.segment
        }
      }
    }
    if(line)lines.push(line)
    if(lines.length<=5&&font*1.22*lines.length<h*.78)break
    font*=.9
  }
  ctx.textAlign="center";ctx.textBaseline="middle"
  ctx.shadowColor=filmColors.layerShadow;ctx.shadowBlur=font*.32;ctx.shadowOffsetY=font*.045
  ctx.fillStyle=filmColors.layerTitle
  lines.forEach((s,i)=>ctx.fillText(s,x,y+(i-(lines.length-1)/2)*font*1.22,maxWidth))
}
export function paintStack(ctx:FrameContext,stack:Layer[],time:number,frames:Map<string,LayerPicture>){
  const w=ctx.canvas.width,h=ctx.canvas.height
  for(const a of stack){
    const alpha=a.opacity*.01*opacityAt(a,time)
    if(a.hidden||!alpha||a.kind==="audio"||a.kind==="level")continue
    ctx.save()
    try{
      ctx.globalAlpha=alpha
      ctx.globalCompositeOperation=a.blend
      const x=w*a.x/100,y=h*a.y/100
      const size=Math.min(w,h)*a.scale/100
      if(a.kind==="title"){
        paintTitle(ctx,a.text,size,x,y)
        continue
      }
      if(a.kind==="effect"){
        const fx=a.effect
        if(fx==="black"||fx==="white"){
          ctx.fillStyle=fx;ctx.fillRect(0,0,w,h)
        }else if(fx==="vignette"){
          const g=ctx.createRadialGradient(w/2,h/2,.22*Math.min(w,h),w/2,h/2,.57*Math.max(w,h))
          g.addColorStop(0,filmColors.vignetteCenter);g.addColorStop(1,filmColors.vignetteEdge);ctx.fillStyle=g;ctx.fillRect(0,0,w,h)
        }else{
          ctx.filter=fx==="warm"?"sepia(.55) saturate(1.35)":fx==="vivid"?"contrast(1.1) saturate(1.65)":"grayscale(1)"
          ctx.drawImage(ctx.canvas,0,0)
        }
        continue
      }
      const media=frames.get(a.id)
      if(!media)continue
      const [width,height]="videoWidth" in media?[media.videoWidth,media.videoHeight]:
        "naturalWidth" in media?[media.naturalWidth,media.naturalHeight]:[media.displayWidth,media.displayHeight]
      if(!width||!height||("readyState" in media&&media.readyState<2))continue
      const s=Math.min(w/width,h/height)*a.scale/100
      ctx.drawImage(media,x-s*width/2,y-s*height/2,s*width,s*height)
    }finally{ctx.restore()}
  }
}

export function previewStack(stack:Layer[],paint:()=>void,error:()=>void){
  const frames=new Map<string,LayerPicture>()
  const media=new Map<string,HTMLMediaElement>()
  const urls:string[]=[]
  let disposed=false
  for(const a of stack){
    if(!a.file)continue
    const url=URL.createObjectURL(a.file)
    urls.push(url)
    if(a.kind==="image"){
      const image=new Image()
      image.onload=paint;image.onerror=()=>{error();paint()};frames.set(a.id,image);image.src=url
    }else{
      const el=document.createElement(a.kind==="audio"?"audio":"video")
      if(el instanceof HTMLVideoElement){el.playsInline=true;frames.set(a.id,el)}
      el.preload="auto";el.muted=true
      el.onloadeddata=el.onseeked=paint
      el.onerror=()=>{error();paint()}
      el.src=url;media.set(a.id,el)
    }
  }
  return {frames,
    // Every picture due at t is decoded and in place, or known to be broken.
    ready(values:Layer[],t:number){
      return values.every(a=>{
        const pic=a.hidden||t<a.start||t>=a.start+a.length?undefined:frames.get(a.id)
        if(pic instanceof HTMLImageElement)return pic.complete
        return !(pic instanceof HTMLVideoElement)||!!pic.error||pic.readyState>=2&&!pic.seeking
      })
    },
    update(values:Layer[],t:number,running:boolean){
      for(const a of values){
        const el=media.get(a.id)
        if(!el)continue
        const local=t-a.start
        const on=local>=0&&local<a.length
        const target=Math.max(0,local*speed(a)+a.offset)/1000
        if(el.playbackRate!==speed(a)){el.preservesPitch=false;el.playbackRate=speed(a)}
        if(!running||!on){if(!el.paused)el.pause()}
        if(!on)continue
        const volume=a.muted||!a.sound?0:Math.min(1,a.gain*.01*opacityAt(a,t)*levelAt(values,a.id,t))
        el.volume=volume;el.muted=!volume
        if(Math.abs(el.currentTime-target)>(running&&!el.paused ? .09 : .001))el.currentTime=target
        if(running&&el.paused&&!el.ended)void el.play().catch(e=>{if(!disposed&&e.name!=="AbortError")error()})
      }
    },
    close(){
      disposed=true
      for(const pic of frames.values())if(pic instanceof HTMLImageElement){pic.onload=pic.onerror=null;pic.removeAttribute("src")}
      for(const el of media.values()){
        el.onloadeddata=el.onseeked=el.onerror=null
        el.pause();el.removeAttribute("src");el.load()
      }
      urls.forEach(url=>URL.revokeObjectURL(url))
    }}
}

type SoundDecoding="packets"|"whole"
// Read AAC a stretch at a time. Other formats have no packet index, so decode those whole.
async function openPcm(file:File,reading:SoundDecoding,whole:Map<File,Float32Array[]>,signal:AbortSignal):Promise<PcmSource>{
  if(reading==="packets"&&!whole.has(file))try{
    const source=await aacPcm(file,signal)
    if(source.length>maxClipSeconds*source.sampleRate){source.close();throw new MixError("audio_duration")}
    try{await source.read(0,1);return source}catch(error){source.close();throw error}
  }catch{signal.throwIfAborted()}
  let channels=whole.get(file)
  if(!channels){
    const buffer=await decodeSound(file,signal)
    if(buffer.sampleRate!==48000||buffer.numberOfChannels>2)throw new MixError("offline_audio")
    channels=Array.from({length:buffer.numberOfChannels},(_,c)=>buffer.getChannelData(c))
    whole.set(file,channels)
  }
  return wholePcm(channels)
}

export async function mixBeds(file:File,m:Montage,silent:boolean,reading:SoundDecoding,opened:PcmSource[],signal:AbortSignal){
  const length=duration(m)*48,levels=layers(m)
  const list=levels.filter(a=>a.file&&a.sound&&!a.muted&&a.gain>0&&a.start<duration(m))
  if(!list.length&&silent)return
  const whole=new Map<File,Float32Array[]>()
  const open=async(source:File)=>{
    const pcm=await openPcm(source,reading,whole,signal)
    opened.push(pcm)
    return pcm
  }
  const base=silent?null:await open(file)
  const track=base&&await streamSound(base,m,m.sound??unity,signal)
  const beds:{a:Layer,pcm:PcmSource}[]=[]
  for(const a of list)beds.push({a,pcm:await open(a.file!)})
  const mix=async(start:number,count:number)=>{
    const output=[new Float32Array(count),new Float32Array(count)]
    if(base&&track){
      await track(start,output.slice(0,base.numberOfChannels))
      if(base.numberOfChannels===1)output[1].set(output[0])
      for(let k=0;k<count;k++){
        const factor=levelAt(levels,"base",(start+k)/48)
        for(const ch of output)ch[k]*=factor
      }
    }
    for(const {a,pcm} of beds){
      const first=a.start*48,from=Math.max(start,first)
      const end=Math.min(start+count,first+a.length*48,length)
      if(from>=end)continue
      const position=(i:number)=>(i-first)*speed(a)+a.offset*48
      const at=Math.floor(position(from))
      const input=await pcm.read(at,Math.floor(position(end-1))+2-at)
      for(let i=from;i<end;i++){
        const gain=a.gain*.01*opacityAt(a,i/48)*levelAt(levels,a.id,i/48)
        const pos=position(i),n=Math.floor(pos),f=pos-n
        output.forEach((ch,c)=>{
          const data=input[Math.min(c,input.length-1)]
          ch[i-start]+=(data[n-at]*(1-f)+data[n+1-at]*f)*gain
        })
      }
      // The last block of a bed is done with its decoder.
      if(end===Math.min(first+a.length*48,length))pcm.close()
    }
    return output
  }
  const limit=createLimiter()
  let block:Float32Array[]=[],blockStart=0,ahead=[new Float32Array(0),new Float32Array(0)]
  return {length,sampleRate:48000,numberOfChannels:2,highest:1,
    // Blocks in order. Each reads a little further, so the limiter sees a peak before it comes.
    async load(start:number){
      signal.throwIfAborted()
      const held=ahead[0].length,count=Math.min(pcmBlock,length-start),end=Math.min(length,start+count+limiterStep)
      const more=await mix(start+held,end-start-held)
      block=more.map((ch,c)=>{
        const all=new Float32Array(end-start)
        all.set(ahead[c]);all.set(ch,held)
        return all
      })
      ahead=block.map(ch=>ch.slice(count))
      if(beds.length)limit(block,count)
      else for(const ch of block)for(let i=0;i<count;i++)ch[i]=Math.max(-1,Math.min(1,ch[i]))
      blockStart=start
    },
    write(start:number,output:Float32Array[]){
      output.forEach((ch,c)=>ch.set(block[c].subarray(start-blockStart,start-blockStart+ch.length)))
    }}
}

async function soundtrack(file:File,m:Montage,silent:boolean,signal:AbortSignal,reading:SoundDecoding="packets",gain=1,attempt=0):Promise<Awaited<ReturnType<typeof prepareAudio>>|undefined>{
  const opened:PcmSource[]=[]
  let audio:Awaited<ReturnType<typeof prepareAudio>>|undefined
  try{
    const mixed=await mixBeds(file,m,silent,reading,opened,signal)
    if(!mixed)return
    audio=await prepareAudio(gain===1?mixed:{...mixed,write(start,output){
      mixed.write(start,output)
      for(const channel of output)for(let i=0;i<channel.length;i++)channel[i]*=gain
    }},signal)
  }catch(error){
    signal.throwIfAborted()
    if(reading==="whole")throw error
  }finally{for(const pcm of opened)pcm.close()}
  // A damaged packet can stop the packet decoder where the browser's file decoder carries on.
  if(!audio)return soundtrack(file,m,silent,signal,"whole",gain,attempt)
  // Lossy encoding can add new peaks. Retry from the original mix before drawing any video.
  const peak=await encodedPeak(audio.encoded,duration(m)*48,signal)
  if(peak>.96&&attempt<2)return soundtrack(file,m,silent,signal,reading,gain*.84/peak,attempt+1)
  if(peak>1)throw new MixError("offline_audio")
  return audio
}

// Seek each source at its own local time. No real-time recording fallback can
// discard a track. The same painter runs before captions in the monitor.
export async function renderLayers(file:File,m:Montage,v:MixVariant,signal:AbortSignal,progress:(t:number)=>void,silent:boolean,spoolId?:string){
  const stack=layers(m)
  const {width,height,captions}=renderPlan(m,v)
  const ms=duration(m),demo=playbackDemo(m)
  const inputs=new Map<string,Awaited<ReturnType<typeof reader>>>()
  const frames=new Map<string,LayerPicture>()
  try{
    // Keep only the compressed track while the picture is encoded, never the PCM of every layer.
    const prepared=await soundtrack(file,m,silent,signal)
    const source=await reader({file,photo:false},signal)
    inputs.set("base",source)
    return await encodeMovie({ms,width,height,signal,progress,prepared,spoolId,async paint(canvas,t,live){
      const {sourceMs}=locate(m,t)
      const frame=await source.at(sourceMs)
      frames.clear()
      for(const a of stack){
        if(!a.file||a.hidden||a.kind==="audio")continue
        if(t<a.start||t>=a.start+a.length){
          inputs.get(a.id)?.close();inputs.delete(a.id)
          continue
        }
        let input=inputs.get(a.id)
        if(!input){input=await reader({file:a.file,photo:a.kind==="image"},live);inputs.set(a.id,input)}
        frames.set(a.id,await input.at(a.offset+(t-a.start)*speed(a)))
      }
      live.throwIfAborted()
      draw(canvas,frame,v,captions.find(c=>c.startMs<=t&&t<c.endMs),t,demo,sourceMs,ctx=>paintStack(ctx,stack,t,frames))
    }})
  }finally{for(const r of inputs.values())r.close()}
}
