import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import type { ArcadePack } from "./packs/index.ts"
import { keep, type ArcadeStorage } from "./storage.ts"

type Cue = "pop" | "move" | "star" | "invalid" | "spark" | "win"
type Sound = { quiet: boolean; music: number; effects: number }

const standard:Sound={quiet:true,music:24,effects:48}
function load(key:string, storage?:ArcadeStorage):Sound {
  try {
    const v=JSON.parse(storage?.getItem(key) || "null")
    if(v && typeof v.quiet==="boolean" && [v.music,v.effects].every(n=>Number.isFinite(n)&&n>=0&&n<=100))
      return {quiet:v.quiet,music:v.music,effects:v.effects}
    return standard
  } catch { return standard }
}

// One original 12s phrase rendered once, looped on the audio thread. Each strike
// fades to zero before the seam. No JS clock or per-beat allocation.
function phrase(ctx:AudioContext) {
  const rate=12000
  const buffer=ctx.createBuffer(1,12*rate,rate)
  const data=buffer.getChannelData(0)
  const steps=[0,12,19,16,9,16,14,21,5,12,19,14,7,16,9,14]
  steps.forEach((pitch,i)=>{
    const start=i*rate*.75
    const frequency=146.83*2**(pitch/12)
    const length=i%4 ? .75 : 2.8
    for(let n=0;n<length*rate;n++){
      const t=n/rate
      const phase=t*frequency*2*Math.PI
      data[start+n]+=(Math.sin(phase)+.16*Math.sin(phase*2.002))*Math.min(1,t*30)*(1-t/length)**3
    }
  })
  return buffer
}

// Start frequency, end frequency and duration. Legacy pop is the move gesture.
const move=[370,245,.052]
const gestures={move,pop:move,star:[740,1109,.105],invalid:[185,110,.095],win:[440,1175,.245]}
const combo=[587.33,659.26,739.99,880]

function mixer(ctx:AudioContext,pack:ArcadePack) {
  let previous=-Infinity, step=0
  let release:(()=>void)|undefined
  function reset(){
    release?.()
    previous=-Infinity
  }
  function play(event:Cue,volume:number){
    if(ctx.state!=="running")return
    const now=performance.now()
    step=now-previous<900?Math.min(step+1,3):0
    previous=event==="spark"?now:-Infinity
    const [from,to,duration]=event==="spark"?[combo[step],combo[step],.075]:gestures[event]
    release?.()
    const tone=ctx.createOscillator(), envelope=ctx.createGain()
    const start=ctx.currentTime, finish=start+duration
    release=tone.onended=()=>{
      tone.onended=null
      tone.disconnect()
      envelope.disconnect()
      release=undefined
    }
    tone.frequency.setValueAtTime(from,start)
    tone.frequency.exponentialRampToValueAtTime(to,finish)
    envelope.gain.setValueAtTime(0,start)
    envelope.gain.linearRampToValueAtTime(volume*.0008,start+.004)
    envelope.gain.exponentialRampToValueAtTime(.00001,finish-.005)
    envelope.gain.linearRampToValueAtTime(0,finish)
    tone.connect(envelope).connect(ctx.destination)
    tone.start(start)
    tone.stop(finish)
  }

  let level=0, generation=0
  let track:HTMLAudioElement|undefined
  let loop:AudioBufferSourceNode|undefined
  const gain=ctx.createGain()
  gain.connect(ctx.destination)
  function stopMusic(){
    generation++
    level=0
    if(track){
      track.pause()
      URL.revokeObjectURL(track.src)
      track.removeAttribute("src")
      track.load()
      track=undefined
    }
    loop?.stop()
    loop=undefined
  }
  async function music(volume:number){
    if(!volume)return stopMusic()
    const active=level>0
    level=volume
    gain.gain.value=level*.00042
    if(track)track.volume=level*.006
    if(active)return
    const request=generation
    // Installing Orbit is the opt-in. Only read an already verified local pack.
    try {
      const blob=await pack.read()
      if(request!==generation)return
      if(blob){
        track=new Audio(URL.createObjectURL(blob))
        track.loop=true
        track.volume=level*.006
        await track.play()
        return
      }
    }catch{
      // A damaged or refused track falls back to the built-in phrase.
      if(request!==generation)return
      const current=level
      stopMusic()
      level=current
    }
    const source=ctx.createBufferSource()
    source.buffer=phrase(ctx)
    source.loop=true
    source.connect(gain)
    source.start()
    loop=source
  }
  function close(){
    reset()
    stopMusic()
    if(ctx.state!=="closed")void ctx.close()
  }
  return {play,reset,music,close}
}

export function useArcadeAudio(key:string, playing:boolean, pack:ArcadePack, revision:number, storage?:ArcadeStorage, gameKey=key, onUnsaved?:()=>void) {
  const [mix,setMix]=useState(()=>load(key,storage))
  const [output,setOutput]=useState<"ready"|"blocked">("ready")
  const [activated,setActivated]=useState(()=>globalThis.navigator?.userActivation?.isActive===true)
  useEffect(()=>{
    if(activated)return
    function activate(event:Event){if(event.isTrusted)setActivated(true)}
    const events=["pointerdown","keydown","click"]
    for(const name of events)window.addEventListener(name,activate,true)
    return ()=>{for(const name of events)window.removeEventListener(name,activate,true)}
  },[activated])

  const enabled=activated&&playing&&!mix.quiet&&!!(mix.music||mix.effects)
  const session=useRef<ReturnType<typeof mixer>|null>(null)
  const stop=useCallback(()=>{
    session.current?.close()
    session.current=null
  },[])
  useLayoutEffect(()=>{
    if(!enabled||document.hidden)return
    try {
      const ctx=new AudioContext({latencyHint:"interactive"})
      session.current=mixer(ctx,pack)
      setOutput(ctx.state==="running"?"ready":"blocked")
      if(ctx.state==="suspended")void ctx.resume().then(()=>{
        if(ctx.state==="running")setOutput("ready")
      },()=>setOutput("blocked"))
    }catch{setOutput("blocked")}
    return stop
  },[enabled,gameKey,key,pack,revision,stop])
  useLayoutEffect(()=>{
    const current=session.current
    void current?.music(mix.music).catch(()=>{if(session.current===current)setOutput("blocked")})
  },[enabled,gameKey,key,pack,revision,mix.music])

  // An old animation must not play through a new game's session.
  const latest=useRef<((event:Cue)=>void)|null>(null)
  const cue=useCallback(function emit(event:Cue){
    if(latest.current!==emit||!mix.effects||document.hidden)return
    try {session.current?.play(event,mix.effects)}catch{setOutput("blocked")}
  },[enabled,key,gameKey,mix.effects])
  useLayoutEffect(()=>{
    latest.current=cue
    session.current?.reset()
    return ()=>{latest.current=null}
  },[cue])

  function adjust(changes:Partial<Sound>){
    const next={...mix,...changes}
    if(next.quiet||(!next.music&&!next.effects))stop()
    setMix(next)
    if(storage&&!keep(storage,key,next))onUnsaved?.()
  }
  return {mix,adjust,cue,denied:output==="blocked",stop}
}
