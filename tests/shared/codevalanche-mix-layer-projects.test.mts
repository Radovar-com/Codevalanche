import { chromium } from "@playwright/test"
import { existsSync } from "node:fs"
import assert from "node:assert/strict"
import test from "node:test"

type Mix = typeof import("../../app/studio/_components/video/storage.ts") & typeof import("../../app/studio/_components/video/layerProjects.ts")
  & typeof import("../../app/studio/_components/video/layerState.ts") & typeof import("../../lib/desktop/video/model.ts")

test("a montage with layers is a separate local copy: name, reopening and deletion never reach the first project",
  { skip: !existsSync(chromium.executablePath()), timeout: 60_000 }, async () => {
    const { build } = await import("esbuild")
    const js = await build({ stdin: { contents: ["storage.ts", "layerProjects.ts", "layerState.ts"]
      .map(f => `export * from "./app/studio/_components/video/${f}"`).concat('export * from "./lib/desktop/video/model.ts"').join("\n"),
      resolveDir: process.cwd() }, bundle: true, globalName: "mix", write: false })
    const browser = await chromium.launch({ headless: true })
    try {
      const context = await browser.newContext({ offline: true, serviceWorkers: "block" })
      const url = "https://mix.invalid/"
      await context.route("**/*", route => route.request().url() === url
        ? route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Mix</title>" }) : route.abort())
      await context.addInitScript({ content: js.outputFiles[0].text + "\nwindow.layerMix = mix" })
      const page = await context.newPage()
      await page.goto(url)
      const scope = JSON.stringify(["tenant", "user", "workspace", "C:\\work", "conversation"])
      const saved = await page.evaluate(async scope => {
        const mix = (window as unknown as { layerMix: Mix }).layerMix
        const store = mix.withLayers(scope, mix.projectStore("first"))!
        const file = new File(["movie"], "holiday.mp4", { type: "video/mp4" })
        const base = mix.init(8000, "youtube")
        const input = { file, history: base, marker: 100, activePlatform: "youtube" as const }
        const plain = await store.save({ ...input, name: "Vacanță" })
        const bed = { ...mix.makeLayer(8000, 0, ""), kind: "audio" as const, sound: true, limit: 8000, file: new File(["song"], "song.wav") }
        const history = mix.place(base, [bed], "Sound")
        const copy = await store.save({ ...input, history, id: plain.id, revision: plain.revision, name: plain.name })
        const again = await store.save({ ...input, history, id: copy.id, revision: copy.revision, name: copy.name })
        return { plain, copy, again }
      }, scope)
      assert.equal(saved.copy.id, "layers/" + saved.copy.id.slice(7))
      assert.equal(saved.copy.name, "Vacanță")
      assert.equal(saved.again.id, saved.copy.id)
      assert.equal(saved.again.revision, 2)

      await page.reload()
      const result = await page.evaluate(async ({ scope, plain, copy }) => {
        const mix = (window as unknown as { layerMix: Mix }).layerMix
        const store = mix.withLayers(scope, mix.projectStore("first"))!
        const count = async (id: string) => mix.layers((await store.open(id)).history.present).length
        const opened = await store.open(copy.id)
        const song = await mix.layers(opened.history.present)[0].file!.text()
        const both = [await count(plain.id), await count(copy.id), mix.layers(mix.undo(opened.history).present).length]
        const listed = (await store.list()).map(item => item.id).sort()
        await store.remove(copy.id, 2)
        const left = [await count(plain.id), await store.open(copy.id).catch(e => e.message)]
        const other = await store.save({ file: opened.file, history: opened.history, marker: 1, activePlatform: "youtube" })
        await store.remove(plain.id, 1)
        return { song, both, listed, left, survivor: await count(other.id), remaining: (await store.list()).length }
      }, { scope, ...saved })
      assert.deepEqual(result, { song: "song", both: [0, 1, 0], listed: [saved.plain.id, saved.copy.id].sort(),
        left: [0, "mix_project_missing"], survivor: 1, remaining: 1 })
    } finally {
      await browser.close()
    }
  })
