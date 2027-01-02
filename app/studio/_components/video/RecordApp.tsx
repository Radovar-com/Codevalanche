"use client"
import { Button } from "@/components/ui/button"
import { cleanup } from "../../../../lib/desktop/video/cleanup.ts"
import { useEffect, useRef, useState, type MouseEvent } from "react"
import { Camera, Check, Mic, MicOff, ScreenShare, StopPlayback } from "../../../../components/ui/icons/definitions"
import { maxSourceBytes } from "../../../../lib/desktop/video/renderPlan.ts"
import type { recordWords } from "./recordWords.ts"
import { followClicks } from "./clicks.ts"
import { DiscardQuestion } from "./DiscardQuestion.tsx"
import { recordingOffer } from "./recordingOffer.ts"
import { stableTrack } from "./media/stableTrack.ts"
import type { DemoClick } from "../../../../lib/desktop/video/demoMotion.ts"
import "./recordApp.css"

type RecordAppProps = {
  translate: ReturnType<typeof recordWords>
  webcamLabel: string
  onReady: (file: File, microphone: boolean, clicks: DemoClick[]) => void
  onActive: (active: boolean) => void
  onFailure?: (reason: RecordFailure) => void
  discard?: { question: string, action: string }
  /** Set where recording was asked for from a menu: Cancel then puts the whole box away. */
  close?: () => void
}
type RecordPhase = "idle" | "chooseWindow" | "recording" | "processing"
type RecordFailure = "denied" | "unsupported" | "failed"
type Take = { clicks: DemoClick[], unsubscribe?: () => void, stopFrames?: () => void, recorder?: MediaRecorder, tracks: MediaStreamTrack[], clock?: number, timeout?: number, cameraEvents?: AbortController }

function release(take: Take) {
  take.cameraEvents?.abort()
  clearTimeout(take.clock)
  clearTimeout(take.timeout)
  try {
    if (take.recorder?.state === "recording") take.recorder.stop()
  } finally {
    // A permission request may resolve after cancellation. A second release
    // then stops only the newly returned tracks.
    for (const track of take.tracks.splice(0)) track.stop()
    take.stopFrames?.()
    take.stopFrames = undefined
    take.unsubscribe?.()
    take.unsubscribe = undefined
  }
}

export function RecordApp({ translate, webcamLabel, onReady, onActive, onFailure, discard, close }: RecordAppProps) {
  const [{ screen, camera }] = useState(() => recordingOffer())
  const active = useRef<Take | null>(null)
  const [phase, setPhase] = useState<RecordPhase>("idle")
  const [error, setError] = useState<RecordFailure | null>(null)
  const [micChoice, chooseMic] = useState<"off" | "on">("off")
  const mic = micChoice === "on"
  const [webcamChoice, chooseWebcam] = useState<"off" | "on">("off")
  const webcam = webcamChoice === "on"
  const [cameraState, setCameraState] = useState<"off" | "live">("off")
  const usingCamera = cameraState === "live"
  const [seconds, setSeconds] = useState(0)
  const [cancelling, setCancelling] = useState<"no" | "asking">("no")
  const stop = useRef<HTMLButtonElement>(null)
  useEffect(() => () => {
    const take = active.current
    active.current = null
    if (take) release(take)
  }, [])
  useEffect(() => { if (phase === "recording" && !usingCamera) stop.current?.focus() }, [phase, usingCamera])

  function reportFailure(reason: RecordFailure) {
    setError(reason)
    onFailure?.(reason)
  }

  function finish(take: Take, failure: RecordFailure | null, file?: File) {
    if (active.current !== take) return
    active.current = null
    release(take)
    setCameraState("off")
    setPhase("idle")
    setCancelling("no")
    if (failure) reportFailure(failure)
    else setError(null)
    onActive(false)
    if (file) onReady(file, mic, take.clicks)
  }

  function cancel() {
    const take = active.current
    if (!take) return
    // The recording keeps running while the question is open.
    if (take.recorder?.state === "recording" && discard && cancelling === "no") return setCancelling("asking")
    finish(take, null)
    close?.()
  }

  function complete(take: Take) {
    if (active.current !== take) return
    if (!take.recorder) return finish(take, null)
    setPhase("processing")
    release(take)
    setCameraState("off")
  }

  async function begin(event: MouseEvent<HTMLButtonElement>) {
    if (!event.nativeEvent.isTrusted || active.current) return
    if (webcam) chooseWebcam("off") // consent is for this take only
    if (!navigator.mediaDevices?.getDisplayMedia || typeof MediaRecorder === "undefined")
      return reportFailure("unsupported")
    const mimeType = ["avc1.420028", "avc1", "avc1.42E01E"].map(codec =>
      "video/mp4;codecs=" + codec + (mic ? ",mp4a.40.2" : "")).find(type => MediaRecorder.isTypeSupported(type))
    if (!mimeType) return reportFailure("unsupported")
    const take: Take = { tracks: [], clicks: [] }
    active.current = take
    setError(null)
    setSeconds(0)
    setPhase("chooseWindow")
    onActive(true)
    if (webcam) {
      take.cameraEvents = new AbortController()
      window.addEventListener("pagehide", () => finish(take, null), { signal: take.cameraEvents.signal })
    }
    try {
      // Only a trusted click reaches the system picker. Never request desktop audio.
      const options = {
        video: { frameRate: { ideal: 30, max: 30 }, width: { ideal: 1920, max: 1920 }, height: { ideal: 1080, max: 1080 } },
        audio: false, monitorTypeSurfaces: "exclude", selfBrowserSurface: "exclude",
        surfaceSwitching: "exclude", systemAudio: "exclude"
      }
      const display = await navigator.mediaDevices.getDisplayMedia(options)
      take.tracks.push(...display.getTracks())
      if (active.current !== take) return release(take)
      const video = display.getVideoTracks()[0]
      const surface = video?.getSettings().displaySurface
      if (!video || (surface !== "browser" && surface !== "window")) return finish(take, "denied")
      setSeconds(-1)
      video.addEventListener("ended", () => complete(take), { once: true })
      const lost = () => finish(take, "failed")
      if (take.cameraEvents) {
        const { signal } = take.cameraEvents
        video.addEventListener("capturehandlechange", lost, { signal })
        video.addEventListener("mute", lost, { signal })
      }
      const cameraModule = webcam ? await import("./media/frameScalerPip.ts") : undefined
      if (active.current !== take) return release(take)
      if (cameraModule && (!cameraModule.canComposeCamera() || !navigator.mediaDevices.getUserMedia))
        return finish(take, "unsupported")
      const stream = new MediaStream()
      if (mic) {
        const input = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true }, video: false })
        take.tracks.push(...input.getTracks())
        if (active.current !== take) return release(take)
        const audio = input.getAudioTracks()[0]
        if (!audio || audio.readyState === "ended") return finish(take, "denied")
        audio.addEventListener("ended", () => complete(take), { once:true })
        stream.addTrack(audio)
      }
      if (video.readyState === "ended") return finish(take, "failed")
      let project: ((point: {x:number, y:number}) => void) | undefined
      if (cameraModule && take.cameraEvents) {
        const signal = take.cameraEvents.signal
        setCameraState("live")
        const lens = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 480, max: 640 }, height: { ideal: 360, max: 480 }, frameRate: { ideal: 15, max: 20 } },
          audio: false,
        })
        take.tracks.push(...lens.getTracks())
        if (active.current !== take) return release(take)
        const camera = lens.getVideoTracks()[0]
        if (!camera || lens.getTracks().length !== 1 || camera.readyState !== "live")
          return finish(take, "denied")
        camera.addEventListener("ended", lost, { signal })
        camera.addEventListener("mute", lost, { signal })
        const source = cameraModule.cameraTrack(video, camera, lost)
        take.stopFrames = source.stop
        await source.ready
        if (active.current !== take) return release(take)
        if (video.muted || camera.muted || source.track.readyState !== "live") return finish(take, "failed")
        project = source.project
        stream.addTrack(source.track)
      } else {
        const source = stableTrack(video, () => finish(take, "failed"))
        take.stopFrames = source.stop
        stream.addTrack(source.track)
      }
      const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 6_000_000, audioBitsPerSecond: 128_000 })
      take.recorder = recorder
      let bytes = 0
      const chunks: Blob[] = []
      recorder.ondataavailable = ({ data }) => {
        if (active.current !== take || !data.size) return
        bytes += data.size
        if (bytes > maxSourceBytes) return finish(take, "failed")
        chunks.push(data)
        if (recorder.state === "recording" && performance.now()-started >= 299_500) complete(take)
      }
      recorder.onerror = () => finish(take, "failed")
      recorder.onstop = () => {
        if (active.current !== take) return
        if (bytes < 128) return finish(take, "failed")
        finish(take, null, new File(chunks, "Codevalanche-demo.mp4", { type: "video/mp4" }))
      }
      const started = performance.now()
      // The picker can resolve before the first captured frame. Observe only
      // the already granted video track. No second capture or microphone.
      const preview = document.createElement("video")
      preview.muted = true
      preview.playsInline = true
      preview.srcObject = new MediaStream(stream.getVideoTracks())
      let firstFrame = 0
      function startedVideo(now: number, mediaTime: number) {
        if (active.current !== take || recorder.state !== "recording") return
        firstFrame = Math.max(started, now - mediaTime * 1000)
        setSeconds(Math.floor((now - firstFrame) / 1000))
      }
      // Recorder startup can precede usable pixels. loadeddata also works
      // when the tab isn't presenting callbacks to the compositor.
      preview.onloadeddata = () => startedVideo(performance.now(), preview.currentTime)
      const frame = preview.requestVideoFrameCallback?.((now, metadata) => {
        startedVideo(now, metadata.mediaTime)
        preview.pause()
        preview.srcObject = null
      })
      const unwatch = followClicks(video, take.clicks, started)
      take.unsubscribe = () => {
        unwatch?.()
        preview.onloadeddata = null
        if (frame !== undefined) preview.cancelVideoFrameCallback?.(frame)
        preview.pause()
        preview.srcObject = null
        if (project) for (const click of take.clicks) {
          project(click)
          click.path?.forEach(project)
        }
        if (firstFrame > started) {
          const delay = Math.round(firstFrame - started)
          take.clicks = take.clicks.filter(c=>c.timeMs >= delay).map(c=>({...c, timeMs:c.timeMs-delay}))
        }
      }
      recorder.start(1000)
      setPhase("recording")
      void cleanup("preview", () => preview.play())
      // One update per shown second, aligned to the first captured frame.
      const tick = () => {
        const elapsed = firstFrame ? Math.max(0, performance.now() - firstFrame) : 0
        if (firstFrame) setSeconds(Math.floor(elapsed / 1000))
        take.clock = window.setTimeout(tick, firstFrame ? 1005 - elapsed % 1000 : 250)
      }
      tick()
      // Leave space for the last encoded video frame and AAC padding.
      take.timeout = window.setTimeout(() => complete(take), 299_500)
    } catch (reason) {
      if (active.current !== take) return release(take)
      const name = reason instanceof DOMException ? reason.name : ""
      finish(take, name === "NotAllowedError" || name === "NotFoundError" ? "denied" : "failed")
    }
  }

  if (!screen) return null
  const waitingForFrame = seconds < 0 && (phase === "chooseWindow" || phase === "recording")
  return <section className="cvcut-record" data-testid="record-box" data-state={phase}>
    {phase === "idle" ? <>
      <Button variant="native" size="unstyled" type="button" className="primary" data-testid="record-start" onClick={event => void begin(event)}>
        <ScreenShare/>{translate(close ? "start" : "record")}
      </Button>
      <Button variant="native" size="unstyled" type="button" data-testid="record-mic" aria-pressed={mic} onClick={() => chooseMic(mic ? "off" : "on")}>
        {mic ? <Mic/> : <MicOff/>}{translate("mic")}
        <span className="cvcut-mic-state" aria-hidden="true"><span>{mic&&<Check size="sm"/>}</span></span>
      </Button>
      {camera && <Button variant="native" size="unstyled" type="button" className="cvcut-camera-choice" data-testid="record-webcam" aria-pressed={webcam}
        onClick={event => { if (event.nativeEvent.isTrusted) chooseWebcam(webcam ? "off" : "on") }}>
        <Camera aria-hidden="true"/>{webcamLabel}
        <span className="cvcut-mic-state" aria-hidden="true"><span>{webcam&&<Check size="sm"/>}</span></span>
      </Button>}
      <small role={error ? "alert" : undefined}>{error ? translate(error) : translate("recordHint")+" "+translate("local")}</small>
      {close && <Button variant="native" size="unstyled" type="button" data-testid="record-close" onClick={close}>{translate("cancel")}</Button>}
    </> : <>
      <strong role="status" data-testid="record-status">
        {waitingForFrame && <progress aria-label={translate("processing")} data-testid="record-preparing"/>}
        {translate(waitingForFrame ? "processing" : phase)}
      </strong>
      {usingCamera && <span className="cvcut-camera-on" role="status" data-testid="record-webcam-indicator">
        <Camera aria-hidden="true"/>{webcamLabel}
      </span>}
      {phase === "recording" && <>
        <time>{seconds < 0 ? "–:––" : [Math.floor(seconds / 60),seconds % 60].map(n=>String(n).padStart(2,"0")).join(":")} / 05:00</time>
        {mic ? <Mic aria-label={translate("mic")}/> : <MicOff aria-label={translate("silent")}/>}
        <Button variant="native" size="unstyled" type="button" className="primary" ref={stop} data-testid="record-stop"
          onClick={() => active.current && complete(active.current)}><StopPlayback/>{translate("stop")}</Button>
      </>}
      {cancelling === "asking" && discard
        ? <DiscardQuestion text={discard.question} stay={translate("cancel")} discard={discard.action}
            onStay={() => { setCancelling("no"); stop.current?.focus() }} onDiscard={cancel}/>
        : <Button variant="native" size="unstyled" type="button" data-testid="record-cancel" onClick={cancel}>{translate("cancel")}</Button>}
      <small>{translate("local")}</small>
    </>}
  </section>
}
