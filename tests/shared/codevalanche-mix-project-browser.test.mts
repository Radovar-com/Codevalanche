import { chromium } from "@playwright/test"
import { existsSync } from "node:fs"
import assert from "node:assert/strict"
import test from "node:test"
import type { MixSave } from "../../lib/desktop/video/library.ts"

declare global {
  interface Window {
    mix: typeof import("../../app/studio/_components/video/storage.ts") & typeof import("../../lib/desktop/video/model.ts")
    editing: MixSave
  }
}

// Opt in with an existing Chrome executable. All requests are fulfilled in memory or blocked.
test("offline IndexedDB persists media, guards revisions and rolls back interrupted writes in two tabs",
  { skip: !existsSync(chromium.executablePath()), timeout: 60_000 }, async () => {
    const { build } = await import("esbuild")
    const js = await build({ stdin: { contents: [
      'export * from "./app/studio/_components/video/storage.ts"',
      'export * from "./lib/desktop/video/model.ts"',
    ].join("\n"), resolveDir: process.cwd() }, bundle: true, globalName: "mix", write: false })
    const browser = await chromium.launch({ headless: true,
      args: ["--disable-background-networking", "--disable-sync", "--disable-extensions", "--renderer-process-limit=2"] })
    try {
      const context = await browser.newContext({ offline: true, serviceWorkers: "block" })
      const url = "https://mix.invalid/"
      await context.route("**/*", route => route.request().url() === url
        ? route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Mix</title>" }) : route.abort())
      await context.addInitScript({ content: js.outputFiles[0].text + "\nwindow.mix = mix" })
      const a = await context.newPage()
      const b = await context.newPage()
      await Promise.all([a.goto(url), b.goto(url)])
      const item = await a.evaluate(async () => {
        const { projectStore, init, apply } = window.mix
        const store = projectStore("user-01")
        const file = new File(["sample-data"], "Știință.mp4", { type: "video/mp4", lastModified: 1500 })
        const history = apply(init(5000, "youtube"), [
          { type: "demo", demo: { title: "Test", background: "Iris", preset: "Tech Bold", zoom: true,
            clicks: [{ x: 0.4, y: 0, timeMs: 200, path: [{ dt: 200, x: 0.1, y: 0.3 }] }] } },
          { type: "split", id: "s0", atMs: 1200 },
        ], "Prepare")
        if ((await indexedDB.databases()).length) throw Error("unexpected storage before save")
        window.editing = { file, history, marker: 1700, activePlatform: "youtube" }
        return store.save(window.editing)
      })
      assert.match(item.id, /^[\da-f-]{36}$/)
      assert.equal(item.name, "Știință")
      assert.equal(item.revision, 1)
      await a.reload()
      for (const page of [a, b]) {
        const result = await page.evaluate(async id => {
          const { projectStore, undo, redo } = window.mix
          const store = projectStore("user-01")
          const p = await store.open(id)
          window.editing = p
          return [p.version, p.marker, p.activePlatform, p.history.pastLabels, p.file.name, p.file.type, p.file.lastModified,
            await p.file.text(), redo(undo(p.history)).present.demo, await store.list(),
            await projectStore("user-0").list(), await projectStore("user-0").open(id).catch(e => e.message)]
        }, item.id)
        assert.deepEqual(result, [2, 1700, "youtube", ["Prepare"], "Știință.mp4", "video/mp4", 1500,
          "sample-data", { title: "Test", background: "Iris", preset: "Tech Bold", zoom: true,
            clicks: [{ x: 0.4, y: 0, timeMs: 200, path: [{ dt: 200, x: 0.1, y: 0.3 }] }] },
          [item], [], "mix_project_missing"])
      }
      const outcomes = await Promise.all([a, b].map((page, i) => page.evaluate(async marker => {
        const store = window.mix.projectStore("user-01")
        return store.save({ ...window.editing, marker }).then(r => r.revision, e => e.message)
      }, 10 + i)))
      assert.deepEqual(outcomes.toSorted(), [2, "mix_project_conflict"])
      const winner = 10 + outcomes.indexOf(2)
      const result = await a.evaluate(async id => {
        const store = window.mix.projectStore("user-01")
        const p = await store.open(id)
        const wrong = new File(["sample-fake"], p.file.name)
        const bad = await store.save({ ...p, file: wrong }).catch(e => e.message)
        const stale = await store.remove(id, 1).catch(e => e.message)
        const renamed = await store.rename(id, p.revision, "Nou")
        const controller = new AbortController()
        const put = IDBObjectStore.prototype.put
        IDBObjectStore.prototype.put = function (...args) {
          const request = put.apply(this, args)
          controller.abort()
          return request
        }
        const aborted = await store.save({ ...p, ...renamed, marker: 123 }, controller.signal).catch(e => e.name)
        IDBObjectStore.prototype.put = put
        const reopened = await store.open(id)
        const copy = await store.save({ file: p.file, history: p.history, activePlatform: p.activePlatform, marker: p.marker })
        if (copy.id === id) throw Error("UUID reused")
        const transaction = IDBDatabase.prototype.transaction
        const touched: string[] = []
        IDBDatabase.prototype.transaction = function (...args) {
          const tx = transaction.apply(this, args)
          touched.push(...tx.objectStoreNames)
          return tx
        }
        const count = (await store.list()).length
        IDBDatabase.prototype.transaction = transaction
        await store.remove(copy.id, copy.revision)
        const deleted = await store.open(copy.id).catch(e => e.message)
        return [bad, stale, aborted, reopened.name, reopened.revision, reopened.marker, count, touched, deleted]
      }, item.id)
      assert.deepEqual(result, ["mix_project_source", "mix_project_conflict", "AbortError", "Nou", 3, winner,
        2, ["recent"], "mix_project_missing"])
      const damage = await b.evaluate(async id => {
        const store = window.mix.projectStore("user-01")
        const valid = await store.open(id)
        await new Promise<void>((resolve, reject) => {
          const req = indexedDB.open("codevalanche-mix-projects")
          req.onsuccess = () => {
            const tx = req.result.transaction(["recent", "edits"], "readwrite")
            tx.objectStore("recent").add({ version: 3 }, ["user-01", "future"])
            tx.objectStore("edits").put({ version: 2, id, history: "{}" }, ["user-01", id])
            tx.oncomplete = () => { req.result.close(); resolve() }
            tx.onabort = () => reject(tx.error)
          }
          req.onerror = () => reject(req.error)
        })
        return [(await store.list()).length, await store.open(id).then(() => false, () => true),
          await store.save(valid).then(() => false, () => true), (await store.list())[0].revision]
      }, item.id)
      assert.deepEqual(damage, [1, true, true, 3])
    } finally { await browser.close() }
  })
