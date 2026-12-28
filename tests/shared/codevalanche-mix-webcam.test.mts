import { chromium } from "@playwright/test"
import { existsSync } from "node:fs"
import test from "node:test"
import assert from "node:assert/strict"
import { canComposeCamera } from "../../app/studio/_components/video/media/frameScalerPip.ts"

test("PiP refuses to proceed without the compositor APIs", t => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "MediaStreamTrackGenerator")
  Object.defineProperty(globalThis, "MediaStreamTrackGenerator", { configurable: true, value: undefined })
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "MediaStreamTrackGenerator", descriptor)
    else Reflect.deleteProperty(globalThis, "MediaStreamTrackGenerator")
  })
  assert.equal(canComposeCamera(), false)
})

// Synthetic tracks only. Replace all capture entry points before rendering React.
// No real permissions, profile, network or camera are used.
const fixture = `
import React from "react"
import { createRoot } from "react-dom/client"
import { RecordApp } from "./app/studio/_components/video/RecordApp.tsx"
const qa = window.qa = { calls: [], tracks: [], files: [], failures: [], mode: "normal" }
qa.recorders = []
const Recorder = window.MediaRecorder
window.MediaRecorder = class extends Recorder {
  constructor(stream, options) {
    super(stream, options)
    const log = []
    qa.recorders.push(log)
    for (const type of ["start", "dataavailable", "error", "stop"])
      this.addEventListener(type, event => log.push([type, event.data?.size, event.error?.name]))
  }
}
const canvases = []
function video(camera) {
  // captureStream may deliver the pre-painted canvas even if no subsequent
  // frame is requested. An unwritten generator is a genuine no-frame track.
  if (!camera && qa.mode === "no-frames") {
    const track = new MediaStreamTrackGenerator({kind:"video"})
    track.getSettings = () => ({ displaySurface:"browser",width:640,height:360 })
    qa.screen=track
    return new MediaStream([track])
  }
  const canvas = document.createElement("canvas")
  canvases.push(canvas)
  canvas.width = camera ? 320 : 640
  canvas.height = camera ? 240 : 360
  const g = canvas.getContext("2d")
  let n = 0
  function paint() {
    g.fillStyle = camera ? "#ed2410" : "#1638eb"
    g.fillRect(0,0,canvas.width,canvas.height)
    g.fillStyle = "white"
    g.fillRect(++n % 50,1,1,1)
  }
  paint()
  const stream = canvas.captureStream(15)
  const [track] = stream.getTracks()
  const original = track.getSettings.bind(track)
  if (!camera) track.getSettings = () => ({ ...original(), displaySurface: qa.mode === "monitor" ? "monitor" : "browser" })
  const interval = setInterval(() => {
    if (track.readyState === "ended") clearInterval(interval)
    else if (camera || n < 8) paint()
  }, 50)
  qa.tracks.push(track)
  if (camera) qa.camera = track
  else qa.screen = track
  return stream
}
Object.defineProperty(navigator, "mediaDevices", { value: {
  async getDisplayMedia(options) {
    qa.calls.push("display")
    if (options.audio !== false || options.monitorTypeSurfaces !== "exclude") throw Error("unsafe-display")
    return video(false)
  },
  async getUserMedia(options) {
    if (options.video === false && options.audio) {
      qa.calls.push("microphone")
      qa.ctx = new AudioContext()
      const stream = qa.ctx.createMediaStreamDestination().stream
      qa.tracks.push(...stream.getTracks())
      return stream
    }
    if (!options.video || options.audio !== false) throw Error("unexpected-audio")
    qa.calls.push("webcam")
    if (qa.mode === "denied") throw new DOMException("synthetic", "NotAllowedError")
    if (qa.mode === "pending") await new Promise(resolve => qa.grant = resolve)
    return video(true)
  }
} })
const Generator = window.MediaStreamTrackGenerator
window.MediaStreamTrackGenerator = class extends Generator {
  constructor(init) { super(init); qa.tracks.push(this) }
}
const root = createRoot(document.getElementById("app"))
qa.unmount = () => root.unmount()
root.render(<RecordApp translate={k=>k} onActive={v=>qa.active=v}
 discard={{ question: "mix.editor.discardRecording", action: "discard" }}
 onReady={(file,mic)=>{qa.files.push(file);qa.mic=mic}}
 onFailure={r=>qa.failures.push(r)}/>)
`

test("Chrome offline records synthetic Webcam, releases devices on failure, cancellation and unmount",
  { skip: !existsSync(chromium.executablePath()), timeout: 130_000 }, async () => {
    const { build } = await import("esbuild")
    const bundled = await build({ stdin: { contents: fixture, loader: "tsx", resolveDir: process.cwd() },
      bundle: true, write: false, minify: true, jsx: "automatic", outfile: "test.js",
      define: { "process.env.NODE_ENV": '"production"' } })
    const browser = await chromium.launch({ headless: true,
      args: ["--disable-background-networking", "--disable-sync", "--disable-extensions", "--mute-audio"] })
    try {
      const context = await browser.newContext({ offline: true, permissions: [], serviceWorkers: "block" })
      const url = "https://mix.invalid/"
      await context.route("**/*", route => route.request().url() === url
        ? route.fulfill({ contentType:"text/html", body:'<!doctype html><div id="app"></div>' }) : route.abort())
      const page = await context.newPage()
      page.setDefaultTimeout(12_000)
      page.on("pageerror", e => console.error("page error", e.message))
      await page.goto(url)
      await page.addStyleTag({ content: bundled.outputFiles.find(f=>f.path.endsWith(".css"))!.text })
      await page.addScriptTag({ content: bundled.outputFiles.find(f=>f.path.endsWith(".js"))!.text })
      const ui = (name:string) => page.getByTestId("record-" + name)
      const dialogs: string[] = []
      page.on("dialog", async dialog => {
        dialogs.push("native")
        await dialog.dismiss()
      })
      const answer = async (choice: "stay" | "discard") => {
        await ui("cancel").click()
        const question = page.getByTestId("clip-question")
        dialogs.push(await question.locator("p").innerText())
        assert.equal(await ui("stop").isVisible(), true)
        await page.getByTestId("clip-question-" + choice).click()
      }
      const qa = () => page.evaluate(() => {
        const q = (window as any).qa
        return { calls:q.calls, files:q.files.length, failures:q.failures, active:q.active, mic:q.mic,
          live:q.tracks.filter((track:MediaStreamTrack)=>track.readyState==="live").length }
      })
      const set = (mode:string) => page.evaluate(mode => {
        const q = (window as any).qa
        q.calls=[]; q.failures=[]; q.mode=mode
      },mode)
      const idle = async () => {
        await ui("start").waitFor()
        assert.equal(await ui("webcam").getAttribute("aria-pressed"), "false")
        assert.equal(await ui("webcam-indicator").count(), 0)
        assert.equal((await qa()).live, 0)
      }
      const start = async (mode:string) => {
        await set(mode)
        await ui("webcam").click()
        assert.deepEqual((await qa()).calls, [])
        await ui("start").click()
      }
      await idle()
      await ui("webcam").evaluate(b => (b as HTMLButtonElement).click())
      await ui("start").evaluate(b => (b as HTMLButtonElement).click())
      assert.deepEqual((await qa()).calls, [])
      await set("no-frames")
      await ui("start").click()
      await ui("preparing").waitFor()
      assert.equal(await ui("status").innerText(), "processing")
      await ui("stop").click()
      await idle()
      assert.equal(dialogs.length, 0)
      assert.equal((await qa()).files, 0)
      await set("normal")
      await ui("start").click()
      await ui("stop").waitFor()
      assert.deepEqual((await qa()).calls, ["display"])
      await answer("discard")
      await idle()
      assert.deepEqual(dialogs, ["mix.editor.discardRecording"])
      await start("normal")
      await ui("stop").waitFor()
      assert.equal(await ui("webcam-indicator").isVisible(), true)
      assert.deepEqual((await qa()).calls, ["display","webcam"])
      await page.waitForFunction(() => (window as any).qa.recorders.at(-1)?.some((event:unknown[])=>event[0]==="dataavailable"))
      assert.equal(await ui("preparing").count(), 0)
      assert.equal(await ui("status").innerText(), "recording")
      await answer("stay")
      assert.equal(await page.getByTestId("clip-question").count(), 0)
      assert.equal(await ui("stop").isVisible(), true, JSON.stringify(await qa()))
      assert.equal(await ui("webcam-indicator").isVisible(), true)
      const count = await page.evaluate(() => (window as any).qa.recorders.at(-1).length)
      await page.waitForFunction(n => (window as any).qa.recorders.at(-1).length > n, count)
      await ui("stop").click()
      await idle()
      assert.deepEqual(dialogs, Array(2).fill("mix.editor.discardRecording"))
      assert.equal((await qa()).files, 1, JSON.stringify(await page.evaluate(()=> {
        const q=(window as any).qa
        return { failures:q.failures,recorders:q.recorders }
      })))
      assert.equal((await qa()).mic, false)
      const proof = await page.evaluate(async () => {
        const file = (window as any).qa.files[0] as File
        const url = URL.createObjectURL(file)
        try {
          const video = document.createElement("video")
          video.muted=true; video.src=url
          const presented = new Promise<void>((ok,no)=>{
            video.requestVideoFrameCallback(()=>ok())
            video.onerror=()=>no(Error("decode"))
          })
          await video.play()
          await presented
          video.pause()
          const canvas = document.createElement("canvas")
          canvas.width = video.videoWidth; canvas.height = video.videoHeight
          const ctx = canvas.getContext("2d")!
          ctx.drawImage(video,0,0)
          const rgb=(x:number,y:number)=>[...ctx.getImageData(x,y,1,1).data].slice(0,3)
          return { width:canvas.width,height:canvas.height,screen:rgb(500,180),webcam:rgb(576,180),
            outside:rgb(576,40),bytes:file.size, audio:new TextDecoder("latin1").decode(await file.arrayBuffer()).includes("soun") }
        } finally { URL.revokeObjectURL(url) }
      })
      console.log("Synthetic PiP",proof)
      assert.equal(proof.width,640); assert.equal(proof.height,360)
      assert.ok(proof.screen[2]>180 && proof.screen[0]<60)
      assert.ok(proof.webcam[0]>180 && proof.webcam[2]<70)
      assert.ok(proof.outside.every(v=>v<60)); assert.equal(proof.audio,false)

      for (const mode of ["monitor","denied"]) {
        await start(mode)
        await idle()
        assert.deepEqual((await qa()).failures,["denied"])
        assert.deepEqual((await qa()).calls,mode==="monitor"?["display"]:["display","webcam"])
      }
      await start("pending")
      await page.waitForFunction(() => !!(window as any).qa.grant)
      await ui("cancel").click()
      await idle()
      await page.evaluate(()=> (window as any).qa.grant())
      await idle()
      assert.equal(dialogs.length, 2)
      await page.evaluate(() => {
        ;(window as any).qa.Worker = window.Worker
        Object.defineProperty(window, "Worker", { configurable:true, value:undefined })
      })
      await start("unsupported")
      await idle()
      assert.deepEqual((await qa()).calls,["display"])
      assert.deepEqual((await qa()).failures,["unsupported"])
      await page.evaluate(() => {
        Object.defineProperty(window, "Worker", { configurable:true, value:class {
          constructor() { throw new DOMException("synthetic", "SecurityError") }
        } })
      })
      await start("worker-blocked")
      await idle()
      assert.deepEqual((await qa()).calls,["display","webcam"])
      assert.deepEqual((await qa()).failures,["failed"])
      await page.evaluate(() => {
        Object.defineProperty(window, "Worker", { configurable:true, value:(window as any).qa.Worker })
      })
      for (const kind of ["mute","ended","capturehandlechange","cancel","pagehide","unmount"]) {
        if (kind === "cancel") await ui("mic").click()
        await start("normal")
        await ui("stop").waitFor()
        if (kind === "cancel") {
          assert.deepEqual((await qa()).calls,["display","microphone","webcam"])
          await answer("discard")
          await page.evaluate(()=> (window as any).qa.ctx.close())
        } else await page.evaluate(kind=>{
          const q=(window as any).qa
          if (kind === "unmount") return q.unmount()
          if (kind === "pagehide") return window.dispatchEvent(new Event(kind))
          const source=kind==="capturehandlechange"?q.screen:q.camera
          source.dispatchEvent(new Event(kind))
        },kind)
        if (kind !== "unmount") await idle()
        else assert.equal((await qa()).live,0)
        if (["mute","ended","capturehandlechange"].includes(kind)) assert.deepEqual((await qa()).failures,["failed"])
        assert.equal((await qa()).files,1)
        if (kind === "cancel") await ui("mic").click()
      }
      assert.deepEqual(dialogs, Array(3).fill("mix.editor.discardRecording"))
    } finally { await browser.close() }
  })
