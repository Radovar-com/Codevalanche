import { cleanup } from "../../../../lib/desktop/video/cleanup.ts"
import type { DemoClick } from "../../../../lib/desktop/video/demoMotion.ts"

// No global mouse hook. Only an opted-in, same-origin tab can announce its own clicks.
// A new, unguessable channel per tab ties the observations to the chosen display track.
type Handle = { handle: string, origin: string }
type CaptureDevices = MediaDevices & { setCaptureHandleConfig?: (config: {
  handle?: string, permittedOrigins?: string[], exposeOrigin?: boolean
}) => void }

export function exposeCaptureTarget() {
  const devices = navigator.mediaDevices as CaptureDevices | undefined
  if (window !== window.top || location.origin === "null" || !devices?.setCaptureHandleConfig || !globalThis.BroadcastChannel) return
  const handle = "cv-mix-" + crypto.randomUUID()
  try {
    devices.setCaptureHandleConfig({ handle, permittedOrigins:[location.origin], exposeOrigin:true })
  } catch { return }
  const channel = new BroadcastChannel(handle)
  let timer = 0
  let clicked = false, lastMove = 0
  function report(e: PointerEvent) {
    if (!e.isTrusted || e.button !== 0 || !e.isPrimary || document.hidden ||
      (e.target instanceof Element && e.target.closest("input,textarea,[contenteditable]"))) return
    clicked = true
    lastMove = performance.now()
    channel.postMessage({ x:e.clientX / innerWidth, y:e.clientY / innerHeight })
  }
  function move(e: PointerEvent) {
    const now = performance.now()
    if (!clicked || !e.isTrusted || !e.isPrimary || document.hidden || now-lastMove < 150 ||
      (e.target instanceof Element && e.target.closest("input,textarea,[contenteditable]"))) return
    lastMove = now
    channel.postMessage({ cursor:[e.clientX / innerWidth, e.clientY / innerHeight] })
  }
  function stop() {
    clicked = false
    clearTimeout(timer)
    window.removeEventListener("pointerdown", report, true)
    window.removeEventListener("pointermove", move, true)
  }
  // The recorder may have closed without a word: ask before giving up.
  function ask() {
    channel.postMessage("still")
    timer = window.setTimeout(stop, 1200)
  }
  channel.onmessage = ({ data }) => {
    if (data === "follow") {
      clearTimeout(timer)
      window.addEventListener("pointerdown", report, true)
      window.addEventListener("pointermove", move, true)
      timer = window.setTimeout(ask, 2300)
    } else stop()
  }
  return () => {
    stop()
    channel.close()
    void cleanup("capture-handle", () => devices.setCaptureHandleConfig?.({}))
  }
}

export function followClicks(track: MediaStreamTrack, clicks: DemoClick[], start: number) {
  try {
    const source = track as MediaStreamTrack & { getCaptureHandle?: () => Handle | null }
    const identity = source.getCaptureHandle?.()
    if (!identity || identity.origin !== location.origin || !/^cv-mix-[a-f0-9-]{36}$/.test(identity.handle)) return
    const channel = new BroadcastChannel(identity.handle)
    const valid = () => source.readyState === "live" && source.getCaptureHandle?.()?.handle === identity.handle
    let samples=0
    channel.onmessage = ({data}) => {
      if (!valid() || !data) return
      if (data === "still") return channel.postMessage("follow")
      if (clicks.length >= 3000) return
      if (Array.isArray(data.cursor)) {
        const click=clicks.at(-1)
        const [x,y]=data.cursor
        if (!click || samples>=2400 || !Number.isFinite(x) || !Number.isFinite(y) ||
          x<0 || x>1 || y<0 || y>1) return
        const dt=Math.round(performance.now()-start)-click.timeMs
        const prev=click.path?.at(-1)
        const origin=prev ?? click
        if(dt-(prev?.dt??0)<150 || Math.hypot(x-origin.x,y-origin.y)<.035) return
        click.path??=[]
        click.path.push({dt,x,y})
        samples++
        return
      }
      const {x,y} = data
      if (Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= 1 && y >= 0 && y <= 1) {
        clicks.push({timeMs:Math.round(performance.now()-start),x,y})
      }
    }
    channel.postMessage("follow")
    return () => { channel.postMessage("stop"); channel.close() }
  } catch { return }
}
