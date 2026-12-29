import { MixError } from "../../../../lib/desktop/video/error.ts"
import { duration, type Montage, type MixVariant } from "../../../../lib/desktop/video/model.ts"
import { cameraMoving, playbackDemo } from "../../../../lib/desktop/video/demoMotion.ts"
import { maxSourceBytes, outputFps as fps, renderPlan, unity } from "../../../../lib/desktop/video/renderPlan.ts"
import { decodeSound, planSound } from "./audio/engine.ts"
import { originals, proxyTime } from "./media/originals.ts"
import { draw, locate, seek } from "./player.ts"
import { checkDuration, encodeMovie } from "./encode.ts"
import type { MixExportStats, MixRender, MixWorkerMessage } from "../../../../lib/desktop/video/renderReport.ts"

// Standalone EDITOR.html supplies a bundled source string. Studio emits a separate worker chunk.
declare const __MIX_INLINE_WORKER__: string | undefined
const trace=(stats:MixExportStats)=>window.dispatchEvent(new CustomEvent("mix:export",{detail:stats}))

function runWorker(request:MixRender,signal:AbortSignal,progress:(ms:number)=>void):Promise<Blob>{
  return new Promise((resolve,reject)=>{
    signal.throwIfAborted()
    let worker:Worker|undefined, url="", timer:ReturnType<typeof setTimeout>|undefined
    const release=()=>{
      signal.removeEventListener("abort",cancel)
      clearTimeout(timer)
      worker?.terminate()
      if(url) URL.revokeObjectURL(url)
    }
    const fail=(reason:string)=>{release();reject(new MixError(reason))}
    const cancel=()=>{release();reject(signal.reason)}
    const watch=()=>{
      clearTimeout(timer)
      timer=setTimeout(()=>fail("worker_stalled"),30000)
    }
    try{
      if(typeof __MIX_INLINE_WORKER__==="string"){
        url=URL.createObjectURL(new Blob([__MIX_INLINE_WORKER__],{type:"text/javascript"}))
        worker=new Worker(url)
      } else {
        worker=new Worker(new URL("./movieWorker.ts", import.meta.url), { type: "module" })
      }
      signal.addEventListener("abort",cancel,{once:true})
      worker.onmessage=({data}:MessageEvent<MixWorkerMessage>)=>{
        if(data.type==="progress"){watch();progress(data.ms);return}
        if(data.type==="error"){fail(data.reason);return}
        release()
        trace(data.stats)
        resolve(data.result)
      }
      worker.onerror=event=>{event.preventDefault();fail("worker_start")}
      worker.onmessageerror=()=>fail("worker_transport")
      watch()
      worker.postMessage(request,request.channels?.map(ch=>ch.buffer as ArrayBuffer)??[])
    }catch{fail("worker_unavailable")}
  })
}

async function sourceChannels(file:File,signal:AbortSignal){
  const decoded=await decodeSound(file,signal)
  if(decoded.sampleRate!==48000 || decoded.numberOfChannels>2) throw new MixError("offline_audio")
  return Array.from({length:decoded.numberOfChannels},(_,ch)=>decoded.getChannelData(ch))
}

export async function exportOffline(file: File, url: string, m: Montage, v: MixVariant, signal: AbortSignal,
  progress: (ms: number) => void, silent = false, spoolId?:string): Promise<Blob> {
  signal.throwIfAborted()
  const ms = duration(m)
  checkDuration(ms)
  if (file.size > maxSourceBytes) throw new MixError("offline_size")
  if (typeof VideoEncoder === "undefined" || (!silent && typeof AudioEncoder === "undefined")) throw new MixError("webcodecs")
  const { width, height, captions } = renderPlan(m, v)
  const started=performance.now()
  const parts=originals(file)
  let fallback="worker_unavailable"
  if(typeof Worker!=="undefined" && typeof OffscreenCanvas!=="undefined"){
    const channels=silent?undefined:await sourceChannels(file,signal)
    try{
      // File identity (and the WeakMap of its originals) does not survive postMessage.
      const proxyParts=parts?.map(({startMs,endMs})=>({startMs,endMs}))
      return await runWorker({version:1,file,montage:m,variant:v,channels,spoolId,proxyParts},signal,progress)
    } catch(error){
      signal.throwIfAborted()
      fallback=error instanceof Error?error.message:"worker_error"
      if(fallback==="invalid-render") throw error
      progress(0)
    }
  }
  // Compatibility path for systems without worker codecs or unsupported sample tables.
  const mixed=silent?undefined:planSound(await sourceChannels(file,signal),48000,m,m.sound??unity)
  const video = document.createElement("video")
  // Tab capture is variable-rate. A still frame may last several seconds.
  // Never reuse it across its measured boundary or across a backwards edit.
  let previousSource = -1, reuseUntil = -1, sameCanvas = false
  const demo = playbackDemo(m)
  try {
    video.muted = true
    video.preload = "auto"
    video.src = url
    const result=await encodeMovie({ width, height, ms, mixed, signal, progress, paint: async (canvas, at, active) => {
      const { sourceMs, segment } = locate(m, at)
      const pictureMs = proxyTime(parts, sourceMs)
      const target = Math.round(pictureMs * 1000)
      const held = !!m.demo && target >= previousSource && target + 1 < reuseUntil && video.readyState >= 2
      previousSource = target
      const caption = captions.find(c => c.startMs <= at && at < c.endMs)
      const stationary = !!demo && at >= 2600 && !caption && !cameraMoving(demo,sourceMs,v.platform!=="youtube")
      if (held) {
        if (!sameCanvas || !stationary) draw(canvas, video, v, caption, at, demo, sourceMs)
        sameCanvas = stationary
        return
      }
      // Check the timestamp Chrome actually decoded. Nudging every seek can
      // duplicate a frame when a cut lands at a half-frame boundary.
      await seek(video, pictureMs, active)
      active.throwIfAborted()
      const decoded = new VideoFrame(video)
      const start = decoded.timestamp
      const length = decoded.duration
      decoded.close()
      reuseUntil = length && start <= target && target < start + length ? start + length : -1
      if (length && start < target && start + length <= target + 1) {
        // A fractional timestamp (e.g. 59/30 s) was truncated to the preceding frame.
        await seek(video, proxyTime(parts, Math.min(segment.endMs - .001, sourceMs + 1)), active)
      } else if (start > target + 1 && pictureMs >= 1) {
        await seek(video, pictureMs - 1, active)
      }
      active.throwIfAborted()
      if (video.readyState < 2 || !video.videoWidth || Math.abs(video.currentTime * 1000 - pictureMs) > 2) {
        throw new MixError("offline_seek")
      }
      draw(canvas, video, v, caption, at, demo, sourceMs)
      sameCanvas = stationary
    } })
    trace({path:"compatibility",codec:"avc1.42E028",preference:"no-preference",
      frames:Math.ceil(ms*fps/1000),elapsedMs:Math.round(performance.now()-started),fallback})
    return result
  } finally {
    video.removeAttribute("src")
    video.load()
  }
}
