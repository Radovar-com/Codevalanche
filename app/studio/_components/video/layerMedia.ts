import { inspect } from "./media/join.ts"
import { decodeSound } from "./audio/engine.ts"
import { levelCache,makeLayer } from "./layerState.ts"

function peaks(file:File,data:AudioBuffer){
  if(levelCache.has(file))return
  const samples=data.getChannelData(0)
  const step=Math.ceil(samples.length/500)
  const values:number[]=[]
  for(let i=0;i<samples.length;i+=step){
    let high=0
    for(let j=i;j<Math.min(i+step,samples.length);j+=4)high=Math.max(high,Math.abs(samples[j]))
    values.push(high)
  }
  levelCache.set(file,values)
}
export async function makeMedia(file:File,total:number,time:number,signal:AbortSignal){
  const a=makeLayer(total,time,"")
  a.file=file
  if(/\.(wav|mp3|m4a|ogg)$/i.test(file.name)){
    const audio=await decodeSound(file,signal)
    peaks(file,audio)
    a.kind="audio";a.sound=true
    a.limit=Math.round(audio.duration*1000)
  }else{
    const part=await inspect(file,signal)
    a.kind=part.photo?"image":"video"
    a.sound=part.audio
    if(!part.photo)a.limit=part.ms
    a.scale=part.photo?36:50
    a.x=71;a.y=31
  }
  if(a.kind!=="image")a.length=Math.min(a.limit,total-a.start)
  return a
}
