import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { build } from "esbuild"
import { attachOriginals, collectOriginals, originalBytes, packOriginals, readOriginals } from "./originals.ts"

const modules = ["storage", "layerProjects", "layerState", "media/join", "media/originals", "projectDatabase"]
type Mix = typeof import("../storage.ts") & typeof import("../layerProjects.ts") & typeof import("../layerState.ts")
  & typeof import("./join.ts") & typeof import("./originals.ts") & typeof import("../projectDatabase.ts")
  & typeof import("../../../../../lib/desktop/video/model.ts")

test("an assembly without extra tracks is a local copy, never a proxy-only native save", { timeout: 90_000 }, async () => {
  const bundle = await build({ stdin: { resolveDir: process.cwd(), contents: modules
    .map(name => 'export * from "./app/studio/_components/video/' + name + '.ts"')
    .concat('export * from "./lib/desktop/video/model.ts"').join("\n") }, bundle: true, globalName: "mix", write: false })
  const browser = await chromium.launch({ headless: true, args: ["--disable-background-networking", "--disable-sync", "--no-first-run"] })
  try {
    const context = await browser.newContext({ offline: true, serviceWorkers: "block", acceptDownloads: false })
    const url = "https://mix.invalid/"
    await context.route("**/*", route => route.request().url() === url
      ? route.fulfill({ contentType: "text/html", body: "<!doctype html>" }) : route.abort())
    await context.addInitScript({ content: bundle.outputFiles[0].text + "\nwindow.originalTest = mix" })
    const page = await context.newPage()
    await page.goto(url)
    const scope = JSON.stringify(["test", "user", "workspace", "/project", "conversation"])
    const saved = await page.evaluate(async scope => {
      const mix = (window as unknown as { originalTest: Mix }).originalTest
      const signal = new AbortController().signal
      const picture = async (color: string) => {
        const canvas = new OffscreenCanvas(160, 90)
        const ctx = canvas.getContext("2d")!
        ctx.fillStyle = color
        ctx.fillRect(0, 0, canvas.width, canvas.height)
        return new File([await canvas.convertToBlob()], "Écran.png", { type: "image/png", lastModified: 1500 })
      }
      const a = await mix.inspect(await picture("red"), signal)
      const b = await mix.inspect(await picture("blue"), signal)
      const parts = [{ ...a, ms: 300 }, { ...b, ms: 400 }, { ...a, ms: 500 }]
      const file = await mix.join(parts, "youtube", signal, () => {})
      const history = mix.assembled(parts, "youtube", "Assemble")
      const desktop = mix.projectStore("native")
      const library = mix.withLayers(scope, desktop)!
      const copy = await library.save({ file, history, marker: 0, activePlatform: "youtube" })
      const inputs = mix.originals(file)!
      const bytes = await Promise.all(parts.map(async p => [...new Uint8Array(await p.file.arrayBuffer())]))
      return { id: copy.id, native: (await desktop.list()).length, ids: inputs.map(p => p.id), bytes }
    }, scope)
    assert.match(saved.id, /^layers\//)
    assert.equal(saved.native, 0)
    assert.equal(new Set(saved.ids).size, 3)
    assert.notDeepEqual(saved.bytes[0], saved.bytes[1])
    await page.reload()
    const updated = await page.evaluate(async ({ scope, id }) => {
      const mix = (window as unknown as { originalTest: Mix }).originalTest
      const library = mix.withLayers(scope, mix.projectStore("native"))!
      const project = await library.open(id)
      const { file } = project, parts = mix.originals(file)!
      const positions = [-1, 0, 299, 300, 699, 700, 1199, 1200].map(t => mix.originalAt(file, t)?.id ?? null)
      const edited = mix.apply(project.history, [
        { type: "move", id: "s700", toIndex: 0 },
        { type: "trim", id: "s700", startMs: 800, endMs: 1080 },
        { type: "split", id: "s0", atMs: 150 },
        { type: "remove", id: "s300" },
      ], "Cut")
      const history = mix.place(edited, [mix.makeLayer(580, 0, "Titlu"),
        { ...mix.makeLayer(580, 0, "Picture"), kind: "image", file: parts[1].file }], "Tracks")
      const copy = await library.save({ ...project, history })
      const bytes = await Promise.all(parts.map(async p => [...new Uint8Array(await p.file.arrayBuffer())]))
      return {
        positions, bytes, shared: parts[0].file === parts[2].file && parts[0].file !== parts[1].file,
        metadata: parts.map(p => [p.file.name, p.file.lastModified, p.file.type, p.width, p.height, p.photo, p.audio]),
        revision: copy.revision, storedFiles: mix.packOriginals(file, 1200)!.files.length,
      }
    }, { scope, id: saved.id })
    const [a, b, c] = saved.ids
    assert.deepEqual(updated, {
      positions: [null, a, a, b, b, c, c, null], shared: true, revision: 2, storedFiles: 2, bytes: saved.bytes,
      metadata: Array(3).fill(["Écran.png", 1500, "image/png", 160, 90, true, false]),
    })
    await page.reload()
    const extension = await page.evaluate(async ({ scope, id }) => {
      const mix = (window as unknown as { originalTest: Mix }).originalTest
      const library = mix.withLayers(scope, mix.projectStore("native"))!
      const { file, history } = await library.open(id)
      const cuts = (h: typeof history) => mix.originalCuts(file, h.present.segments)
        .map(p => [p.id, p.segmentId, p.startMs, p.endMs, p.inMs, p.outMs])
      const prev = mix.undo(history), initial = mix.undo(prev), next = mix.redo(mix.redo(initial))
      const signal = new AbortController().signal
      const imported = new File([file], "Source.mp4", { type: file.type })
      const media = await mix.inspect(imported, signal)
      const parts = [{ ...media, file }, media]
      const joined = await mix.join(parts, "youtube", signal, () => {})
      const extended = mix.assembled(parts, "youtube", "Extend", { history, platform: "youtube", marker: 0 })
      const copy = await library.save({ file: joined, history: extended, marker: 0, activePlatform: "youtube" })
      const legacy = await library.save({ file: imported, history: mix.init(1200, "youtube"), marker: 0, activePlatform: "youtube" })
      const serialized = mix.serializeHistory(extended)
      const originals = mix.originals(joined)!
      return {
        cuts: cuts(history), redo: cuts(next), before: cuts(initial),
        tracks: [prev, history, next].map(h => mix.layers(h.present).map(l => l.file?.name ?? l.text)),
        projected: mix.originalCuts(file, [{ id: "both", startMs: 280, endMs: 330 }]).map(p => [p.id, p.inMs, p.outMs]),
        inJson: originals.some(p => serialized.includes(p.id) || serialized.includes(p.file.name)),
        ids: originals.map(p => p.id), extendedId: copy.id, legacyId: legacy.id,
      }
    }, { scope, id: saved.id })
    const cuts = [[c, "s700", 800, 1080, 100, 380], [a, "s0", 0, 150, 0, 150], [a, "s150", 150, 300, 150, 300]]
    assert.deepEqual(extension.cuts, cuts)
    assert.deepEqual(extension.redo, cuts)
    assert.deepEqual(extension.before, [[a,"s0",0,300,0,300],[b,"s300",300,700,0,400],[c,"s700",700,1200,0,500]])
    assert.deepEqual(extension.tracks, [[], ["Titlu","Écran.png"], ["Titlu","Écran.png"]])
    assert.deepEqual(extension.projected, [[a,280,300],[b,0,30]])
    assert.equal(extension.inJson, false)
    assert.deepEqual(extension.ids.slice(0, 3), saved.ids)
    assert.match(extension.extendedId, /^layers\//)
    assert.doesNotMatch(extension.legacyId, /^layers\//)
    await page.reload()
    const checked = await page.evaluate(async ({ scope, id, extension }) => {
      const mix = (window as unknown as { originalTest: Mix }).originalTest
      const library = mix.withLayers(scope, mix.projectStore("native"))!
      const legacy = await library.open(extension.legacyId)
      await library.remove(id, 2)
      const { file, history } = await library.open(extension.extendedId)
      const rows = mix.originals(file)!
      const originalMovie = rows[3].file
      const digest = async (f: File) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", await f.arrayBuffer()))]
      return {
        same: (await digest(legacy.file)).join() === (await digest(originalMovie)).join(),
        legacy: !mix.originals(legacy.file) && !mix.originalAt(legacy.file, 0) && !mix.originalCuts(legacy.file, legacy.history.present.segments).length,
        ids: rows.map(p => p.id), files: rows.map(p => p.file.name), length: history.sourceDurationMs,
        tracks: mix.layers(history.present).length, undo: mix.originalCuts(file, mix.undo(history).present.segments).map(p=>p.id),
      }
    }, { scope, id: saved.id, extension })
    assert.deepEqual(checked, {
      same: true, legacy: true, ids: extension.ids, files: ["Écran.png","Écran.png","Écran.png","Source.mp4"],
      length: 2400, tracks: 2, undo: [c, a, a],
    })
    const corruption = await page.evaluate(async ({ scope, id }) => {
      const mix = (window as unknown as { originalTest: Mix }).originalTest
      const source = await mix.withLayers(scope, mix.projectStore("native"))!.open(id)
      const store = mix.projectStore("corrupt")
      const copy = await store.save({ file: source.file, history: source.history, marker: 0, activePlatform: "youtube" })
      const open = await store.open(copy.id)
      await mix.transaction([mix.sources], "readwrite", undefined, async tx => {
        const table = tx.objectStore(mix.sources), key = ["corrupt", copy.id]
        const record = await mix.read(table.get(key))
        delete record.originals
        table.put(record, key)
      })
      const load = await store.open(copy.id).catch(e => e.message)
      const update = await store.save(open).catch(e => e.message)
      return { load, update, revision: (await store.list())[0].revision }
    }, { scope, id: extension.extendedId })
    assert.deepEqual(corruption, { load: "mix_project_corrupt", update: "mix_project_corrupt", revision: 1 })
  } finally { await browser.close() }
})

test("broken or ambiguous source maps are rejected before exposing a partial project", () => {
  const file = new File(["input"], "a.png")
  const part = { file, audio: false, photo: true, width: 400, height: 300, poster: "", ms: 500 }
  const proxy = attachOriginals(new File(["proxy"], "mix.mp4"), collectOriginals([part, part]))
  const data = packOriginals(proxy, 1000)!
  assert.equal(readOriginals(undefined, 1000), undefined)
  assert.equal(readOriginals(data, 1000)?.[0].file, file)
  assert.throws(() => packOriginals(proxy, 1001), /mix_project_corrupt/)
  const [a, b] = data.parts
  for (const patch of [
    { id: a.id }, { id: "" }, { ref: 1 }, { ref: -1 }, { ref: 0.01 }, { startMs: 499 }, { startMs: 501 },
    { endMs: 999 }, { endMs: 1001 }, { inMs: 5 }, { outMs: 499 }, { width: 0 }, { height: Infinity },
    { audio: true }, { photo: "yes" },
  ]) {
    assert.throws(() => readOriginals({ ...data, parts: [a, { ...b, ...patch }] }, 1000), /mix_project_corrupt/)
  }
  for (const broken of [
    null, {}, { ...data, version: 2 }, { ...data, files: [new Blob(["input"])] },
    { ...data, files: [file, new File(["other"], "b.mp4")] }, { ...data, files: [] },
    { ...data, parts: [] }, { ...data, parts: [null, b] }, { ...data, parts: new Array(257) },
  ]) assert.throws(() => readOriginals(broken, 1000), /mix_project_corrupt/)
})

test("nested assemblies count distinct inputs and limit occurrences independently of visible segments", () => {
  const file = new File(["untouched original"], "movie.mp4")
  const part = { file, audio: true, photo: false, width: 400, height: 300, poster: "", ms: 500 }
  const rows = collectOriginals([part, part])
  const proxy = attachOriginals(new File(["proxy"], "mix.mp4"), rows)
  const previous = { ...part, file: proxy, ms: 1000 }
  const twice = collectOriginals([previous, previous])
  assert.equal(originalBytes([proxy, file, proxy]), file.size)
  assert.equal(new Set(twice.map(p => p.id)).size, 4)
  assert.deepEqual(twice.slice(0, 2), rows)
  assert.ok(twice.every(p => p.audio && p.file === file))
  assert.throws(() => collectOriginals([...Array(128).fill(previous), part]), /segments/)
  assert.throws(() => collectOriginals([{ ...previous, ms: 999 }]), /mix_project_corrupt/)
})
