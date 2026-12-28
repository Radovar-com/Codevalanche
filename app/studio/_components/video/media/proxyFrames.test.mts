import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { build } from "esbuild"

type ProxyMix = typeof import("./join.ts") & typeof import("./originals.ts") & typeof import("./sequence.ts")
  & typeof import("../encode.ts") & typeof import("../player.ts") & typeof import("../slip.ts")
  & typeof import("../../../../../lib/desktop/video/model.ts")

test("a reordered proxy starts on its own first frame and slips one picture in either direction", { timeout: 60_000 }, async () => {
  const bundle = await build({ stdin: { resolveDir: process.cwd(), contents:
    ["media/join", "media/originals", "media/sequence", "encode", "player", "slip"]
      .map(name => 'export * from "./app/studio/_components/video/' + name + '.ts"')
      .concat('export * from "./lib/desktop/video/model.ts"').join("\n") }, bundle: true, globalName: "mix", write: false })
  const browser = await chromium.launch({ args: ["--disable-background-networking", "--mute-audio"] })
  try {
    const page = await browser.newPage({ offline: true, serviceWorkers: "block" })
    const url = "https://mix.invalid/"
    await page.route("**/*", route => route.request().url() === url
      ? route.fulfill({ contentType: "text/html", body: "<!doctype html>" }) : route.abort())
    await page.goto(url)
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
    for (const ms of [1000, 1033, 1067, 1050]) {
      const result = await page.evaluate(async ms => {
        const mix = (window as unknown as { mix: ProxyMix }).mix
        const options = { signal: AbortSignal.timeout(15000), width: 160, height: 96, progress() {} }
        const file = (data: Blob, name: string) => new File([data], name + ".mp4", { type: "video/mp4" })
        const clip = async (ms: number, colour: string) => mix.inspect(file(await mix.encodeMovie({ ...options, ms,
          paint(canvas) {
            const ctx = canvas.getContext("2d")!
            if (!("fillStyle" in ctx)) throw Error("canvas")
            ctx.fillStyle = colour
            ctx.fillRect(0, 0, canvas.width, canvas.height)
          },
        }), colour), options.signal)
        const parts = [await clip(ms, "red"), await clip(4000, "blue")]
        const proxy = await mix.join(parts, "youtube", options.signal, () => {})
        const saved = structuredClone(mix.packOriginals(proxy, ms + 4000))
        const reopened = mix.attachOriginals(file(proxy, "Saved"), mix.readOriginals(saved, ms + 4000))
        const h = mix.assembled(parts, "youtube", "Join"), b = h.present.segments[1]
        const edit = mix.apply(h, [{ type: "trim", id: b.id, startMs: ms, endMs: ms + 3000 },
          { type: "move", id: b.id, toIndex: 0 }], "Move")
        const input = await mix.openSequence(reopened, options.signal)
        const frames: number[] = []
        const at = (m: typeof h.present, t = 0) => input.frameAt(mix.locate(m, t).sourceMs)
        const index = (f: VideoFrame) => Math.round(f.timestamp * 30 / 1e6)
        const colour = (f: VideoFrame) => {
          const ctx = new OffscreenCanvas(160, 96).getContext("2d")!
          ctx.drawImage(f, 0, 0)
          const [red, , blue] = ctx.getImageData(80, 48, 1, 1).data
          return blue > 180 ? "B" : red > 180 ? "A" : "?"
        }
        try {
          let current = edit
          for (const step of [0, 1, 1, 1, -1, -1, -1]) {
            if (step) current = mix.slip(current, b, step, "Slip")
            frames.push(index(await at(current.present)))
          }
          const m = edit.present
          const movie = await mix.encodeMovie({ ...options, ms: mix.duration(m), async paint(canvas, t) {
            mix.draw(canvas, await at(m, t), m.variants[0])
          } })
          const output = await mix.openSequence(file(movie, "Edited"), options.signal)
          try {
            const edges: string[] = []
            for (const t of [0, 34, 67, 2967, 3000, mix.duration(m) - 1]) edges.push(colour(await output.frameAt(t)))
            return { edges, frames }
          } finally { output.close() }
        } finally { input.close() }
      }, ms)
      assert.deepEqual(result, { edges: ["B", "B", "B", "B", "A", "A"],
        frames: [0, 1, 2, 3, 2, 1, 0].map(n => Math.ceil(ms * 30 / 1000) + n) }, "First clip length " + ms)
    }
  } finally { await browser.close() }
})
