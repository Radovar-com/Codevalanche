import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { build } from "esbuild"

type LegacyProbe = typeof import("./storage.ts") & typeof import("./projectDatabase.ts")
  & typeof import("./media/originals.ts") & typeof import("../../../../lib/desktop/video/model.ts")

test("a save using the previous V2 edit format retains the original files and their integrity checks", async () => {
  const script = await build({ stdin: { resolveDir: process.cwd(), contents: ["storage", "projectDatabase", "media/originals"]
    .map(name => 'export * from "./app/studio/_components/video/' + name + '.ts"')
    .concat('export * from "./lib/desktop/video/model.ts"').join("\n") }, bundle: true, globalName: "mix", write: false })
  const browser = await chromium.launch({ headless: true })
  try {
    const context = await browser.newContext({ offline: true, serviceWorkers: "block", acceptDownloads: false })
    const url = "https://mix.invalid/"
    await context.route("**/*", route => route.request().url() === url
      ? route.fulfill({ contentType: "text/html", body: "<!doctype html>" }) : route.abort())
    await context.addInitScript({ content: script.outputFiles[0].text + "\nwindow.legacyProbe = mix" })
    const page = await context.newPage()
    await page.goto(url)
    const project = await page.evaluate(async () => {
      const mix = (window as unknown as { legacyProbe: LegacyProbe }).legacyProbe
      const scope = "demo", store = mix.projectStore(scope)
      const part = { file: new File(["input"], "source.mp4"), ms: 2500, width: 640, height: 360,
        audio: false, photo: false, poster: "" }
      const file = mix.attachOriginals(new File(["proxy"], "mix.mp4"), mix.collectOriginals([part, part]))
      const input = { file, history: mix.init(5000, "youtube"), marker: 0, activePlatform: "youtube" as const }
      const item = await store.save(input)
      const key = [scope, item.id]
      // V2 in 744b0db2 replaces the whole edit record, writing only these six
      // fields. Updating a project leaves the immutable sources row alone.
      await mix.transaction([mix.edits, mix.recent], "readwrite", undefined, async tx => {
        const edits = tx.objectStore(mix.edits), recent = tx.objectStore(mix.recent)
        const { version, id, history, activePlatform, layers } = await mix.read(edits.get(key))
        edits.put({ version, id, history, marker: 2100, activePlatform, layers }, key)
        recent.put({ ...await mix.read(recent.get(key)), revision: 2 }, key)
      })
      return { key, scope, id: item.id }
    })
    await page.reload()
    const result = await page.evaluate(async ({ key, scope, id }) => {
      const mix = (window as unknown as { legacyProbe: LegacyProbe }).legacyProbe
      const store = mix.projectStore(scope)
      const opened = await store.open(id)
      const originals = mix.originals(opened.file)!
      const corrupt = async (target: string, patch: Record<string, unknown>) => {
        await mix.transaction([target], "readwrite", undefined, async tx => {
          const table = tx.objectStore(target)
          table.put({ ...await mix.read(table.get(key)), ...patch }, key)
        })
        return await store.open(id).then(() => "opened", e => e.message)
      }
      const errors = [
        await corrupt(mix.edits, { originalCount: 1 }),
        await corrupt(mix.edits, { originalCount: 2 }),
        await corrupt(mix.sources, { originalCount: undefined }),
        await corrupt(mix.sources, { originalCount: 2 }),
        await corrupt(mix.edits, { originalCount: undefined }),
        await corrupt(mix.sources, { originalCount: 1 }),
        await corrupt(mix.sources, { originalCount: 2, originals: undefined }),
      ]
      const after = await store.save(opened).then(() => "saved", e => e.message)
      return { marker: opened.marker, restored: await Promise.all(originals.map(p => p.file.text())), errors,
        after, revision: (await store.list())[0].revision }
    }, project)
    assert.deepEqual(result, { marker: 2100, restored: ["input", "input"],
      errors: ["mix_project_corrupt", "opened", "opened", "opened", "opened", "mix_project_corrupt", "mix_project_corrupt"],
      after: "mix_project_corrupt", revision: 2 })
  } finally { await browser.close() }
})
