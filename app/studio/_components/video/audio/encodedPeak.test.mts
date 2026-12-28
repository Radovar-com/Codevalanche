import assert from "node:assert/strict"
import test from "node:test"
import { existsSync } from "node:fs"
import { chromium } from "@playwright/test"
import { build } from "esbuild"

type Tools = typeof import("../layerOutput.ts") & typeof import("../encode.ts") &
  typeof import("../mp4.ts") & typeof import("../layerState.ts") & typeof import("../../../../../lib/desktop/video/model.ts")

test("a loud multilayer MP4 stays within full scale after AAC decoding at 48 and 44.1 kHz",
  { skip: !existsSync(chromium.executablePath()), timeout: 60_000 }, async t => {
  const bundle = await build({ stdin: { contents: [
    'export * from "./app/studio/_components/video/layerOutput.ts"',
    'export * from "./app/studio/_components/video/layerState.ts"',
    'export * from "./app/studio/_components/video/encode.ts"',
    'export * from "./app/studio/_components/video/mp4.ts"',
    'export {init} from "./lib/desktop/video/model.ts"',
  ].join("\n"), resolveDir: process.cwd() }, bundle: true, globalName: "mix", write: false })
  const browser = await chromium.launch({ headless: true,
    args: ["--disable-background-networking", "--disable-sync", "--disable-component-update", "--mute-audio"] })
  try {
    const context = await browser.newContext({ offline: true, serviceWorkers: "block" })
    const url = "https://mix.invalid/"
    await context.route("**/*", route => route.request().url() === url
      ? route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Mix</title>" }) : route.abort())
    const page = await context.newPage()
    await page.goto(url)
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
    const peaks = await page.evaluate(async () => {
      const mix = (window as unknown as { mix: Tools }).mix
      if (typeof VideoEncoder === "undefined" || typeof AudioEncoder === "undefined" ||
        typeof AudioDecoder === "undefined" || typeof VideoDecoder === "undefined" ||
        !(await AudioEncoder.isConfigSupported({ codec:"mp4a.40.2", sampleRate:48000, numberOfChannels:1, bitrate:128000 })).supported ||
        !(await VideoEncoder.isConfigSupported({ codec:"avc1.42E028", width:1920, height:1080, bitrate:8000000, framerate:30 })).supported) return
      const ms = 3000
      const signal = new AbortController().signal
      // Quiet 997/1103 Hz test signals followed by deterministic broadband bursts.
      async function source(second: boolean) {
        let state = second ? 4512 : 3194
        const mixed = { sampleRate:48000, numberOfChannels:1, highest:1, length:ms * 48,
          write(start:number, [data]: Float32Array[]) {
            for (let i=0; i<data.length; i++) {
              const j = start+i
              state = (Math.imul(state,1664525)+1013904223) >>> 0
              const sine = Math.sin((second ? 1103 : 997) * 2 * Math.PI * j / 48000)
              data[i] = j>=96000 ? .65*(state/2147483648-1) : sine*(j%48000<5500 ? .72 : .045)
            }
          } }
        const blob = await mix.encodeMovie({ width:320, height:180, ms, signal, mixed, progress() {},
          async paint(canvas) {
            const ctx = (canvas as HTMLCanvasElement).getContext("2d")!
            ctx.fillStyle = second ? "purple" : "teal"
            ctx.fillRect(0,0,320,180)
          } })
        return new File([blob], second ? "overlay.mp4" : "source.mp4", { type:"video/mp4" })
      }
      const main = await source(false), layer = await source(true)
      const h = mix.place(mix.init(ms,"youtube"), [{ ...mix.makeLayer(ms,0,"B"), kind:"video",
        file:layer, sound:true, length:ms, limit:ms, scale:35, gain:145 }], "Test")
      const blob = await mix.renderLayers(main,h.present,h.present.variants[0],signal,()=>{},false)
      const peaks = []
      for (const rate of [48000,44100]) {
        const decoded = await new OfflineAudioContext(2,1,rate).decodeAudioData(await blob.arrayBuffer())
        let peak = 0
        for(let c=0;c<decoded.numberOfChannels;c++) for (const x of decoded.getChannelData(c)) peak = Math.max(peak,Math.abs(x))
        peaks.push(peak)
      }
      return peaks
    })
    if (!peaks) return t.skip("No AVC/AAC WebCodecs")
    assert.ok(peaks.every(p => p > .2 && p <= 1), "decoded peaks "+peaks.join(", "))
  } finally { await browser.close() }
})
