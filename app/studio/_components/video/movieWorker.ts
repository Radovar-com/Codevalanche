import type { MixRender, MixWorkerMessage } from "../../../../lib/desktop/video/renderReport.ts"
import { duration } from "../../../../lib/desktop/video/model.ts"
import { cameraMoving, playbackDemo } from "../../../../lib/desktop/video/demoMotion.ts"
import { outputFps as fps, renderPlan, unity } from "../../../../lib/desktop/video/renderPlan.ts"
import { draw, locate } from "./player.ts"
import { openSequence } from "./media/sequence.ts"
import { encodeMovie, prepareAudio } from "./encode.ts"
import { planSound } from "./audio/engine.ts"

const report = (message:MixWorkerMessage) => globalThis.postMessage(message)

// A browser may reject instead of answering "no" for a profile it does not know.
async function supported(config:VideoEncoderConfig) {
  try { return (await VideoEncoder.isConfigSupported(config)).supported===true }
  catch { return false }
}

async function render({version,file,montage:m,variant:v,channels,spoolId,proxyParts}:MixRender) {
  const started=performance.now()
  if(version!==1) return report({type:"error",reason:"invalid-render"})
  if(typeof OffscreenCanvas==="undefined" || typeof VideoDecoder==="undefined" || typeof VideoEncoder==="undefined" ||
    (channels && typeof AudioEncoder==="undefined")) return report({type:"error",reason:"unsupported-media"})
  const ms=duration(m)
  const {width,height,captions}=renderPlan(m,v)
  const demo=playbackDemo(m)
  let prepared: Awaited<ReturnType<typeof prepareAudio>> | undefined
  if(channels){
    try { prepared=await prepareAudio(planSound(channels,48000,m,m.sound ?? unity)) }
    catch { return report({type:"error",reason:"codec-failure"}) }
    finally { channels.length=0 }
  }
  const signal=new AbortController().signal
  // Prefer hardware only when the runtime accepts the exact dimensions and profile.
  // Never publish an attempt with missing packets, changed AVC config or reordered timestamps.
  const configs:VideoEncoderConfig[]=[
    { codec:"avc1.640028",hardwareAcceleration:"prefer-hardware",bitrate:6_000_000,latencyMode:"realtime",
      width,height,framerate:fps,avc:{format:"avc"} },
    { codec:"avc1.42E028",hardwareAcceleration:"prefer-software",bitrate:8_000_000,latencyMode:"quality",
      width,height,framerate:fps,avc:{format:"avc"} }
  ]
  let retried=false
  for(const config of configs){
    if(!await supported(config)) continue
    let source: Awaited<ReturnType<typeof openSequence>>
    try { source=await openSequence(file,signal,proxyParts) }
    catch { return report({type:"error",reason:"unsupported-media"}) }
    let lastTimestamp=-1, lastSource=-1, unchanged=false, previousProgress=-1
    try {
      let disk=false
      const result=await encodeMovie({ms,width,height,config,offscreen:true,prepared,signal,spoolId,onDisk:()=>{disk=true},
        progress(value){
          const now=performance.now()
          if(previousProgress<0 || now-previousProgress>=100 || value===ms){
            previousProgress=now
            report({type:"progress",ms:value})
          }
        },
        async paint(canvas,at,active){
          active.throwIfAborted()
          const {sourceMs}=locate(m,at)
          const frame=await source.frameAt(sourceMs)
          active.throwIfAborted()
          const caption=captions.find(c=>c.startMs<=at && at<c.endMs)
          const plain=!caption && (!demo || (at>=2600 && !cameraMoving(demo,sourceMs,v.platform!=="youtube")))
          const reuse=plain && unchanged && frame.timestamp===lastTimestamp && sourceMs>=lastSource &&
            sourceMs-lastSource<=1000/fps+.01
          if(!reuse) draw(canvas,frame,v,caption,at,demo,sourceMs)
          lastTimestamp=frame.timestamp
          lastSource=sourceMs
          unchanged=plain
          return reuse
        }
      })
      report({type:"done",result,stats:{path:"worker",codec:config.codec,disk,
        preference:config.hardwareAcceleration??"no-preference",frames:Math.ceil(ms*fps/1000),
        elapsedMs:Math.round(performance.now()-started),fallback:retried?"hardware-rejected":undefined}})
      return
    } catch {
      retried=true
    } finally {source.close()}
  }
  report({type:"error",reason:"codec-failure"})
}

globalThis.onmessage=({data}:MessageEvent<MixRender>)=>{
  void render(data).catch(()=>report({type:"error",reason:"invalid-render"}))
}
