import { chromium } from "@playwright/test"
import { existsSync } from "node:fs"
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { muxMp4, SampleStore } from "../../app/studio/_components/video/mp4.ts"
import { exportSpool, removeSpool } from "../../app/studio/_components/video/media/exportSpool.ts"

const block = 2 * 1024 * 1024
const rootName = (id: string) => "cv-mix-spool-v1-" + id + ".avc"

function storage(t: TestContext, options: { deny?: boolean, stall?: boolean } = {}) {
  const files = new Map<string, Uint8Array>()
  const locks = new Set<string>()
  const writes: number[] = []
  const removed: string[] = []
  const root = {
    async getFileHandle(name: string, opt?: { create: boolean }) {
      if (!files.has(name)) {
        if (!opt?.create) throw new DOMException("", "NotFoundError")
        files.set(name, new Uint8Array())
      }
      return {
        async createSyncAccessHandle() {
          if (options.deny) throw new DOMException("", "NotAllowedError")
          locks.add(name)
          return {
            write(bytes: Uint8Array, { at }: { at: number }) {
              const old = files.get(name)!
              assert.ok(locks.has(name))
              assert.equal(at, old.length)
              writes.push(bytes.length)
              if (options.stall) return 0
              const count = Math.min(bytes.length, block / 2)
              const result = new Uint8Array(at + count)
              result.set(old)
              result.set(bytes.subarray(0, count), at)
              files.set(name, result)
              return count
            },
            flush() { assert.ok(locks.has(name)) },
            close() { assert.ok(locks.delete(name)) },
          }
        },
        async getFile() {
          assert.ok(!locks.has(name))
          return new File([Uint8Array.from(files.get(name)!)], name)
        },
      }
    },
    async removeEntry(name: string) {
      removed.push(name)
      if (locks.has(name)) throw new DOMException("", "NoModificationAllowedError")
      if (!files.delete(name)) throw new DOMException("", "NotFoundError")
    },
  }
  const previous = Object.getOwnPropertyDescriptor(navigator, "storage")
  Object.defineProperty(navigator, "storage", { configurable: true, value: { getDirectory: async () => root } })
  t.after(() => {
    if (previous) Object.defineProperty(navigator, "storage", previous)
    else Reflect.deleteProperty(navigator, "storage")
  })
  return { files, writes, removed, locks }
}

test("short writes, a final partial block, and AAC produce byte-identical synchronous MP4", async t => {
  const { files, writes } = storage(t)
  const id = crypto.randomUUID()
  const limit = { left: block + 12 }
  const spool = await exportSpool(id, limit)
  assert.ok(spool)
  const ram = new SampleStore()
  const audio = new SampleStore(limit)
  audio.add(Uint8Array.of(4, 9), true, 1024)
  const data = new Uint8Array(block / 2)
  for (const n of [1, 2, 3]) {
    const packet = n < 3 ? data.fill(n) : data.subarray(0, 10).fill(n)
    ram.add(packet, n === 1, 3000)
    spool.frames.add(packet, n === 1, 3000)
  }
  assert.equal(limit.left, 0)
  assert.throws(() => spool.frames.add(Uint8Array.of(1), false, 3000), /size/)
  assert.throws(() => spool.frames.finish())
  assert.deepEqual(writes, [block, block / 2])
  await Promise.all([spool.seal(), spool.seal()])
  assert.deepEqual(writes, [block, block / 2, 10])
  const parts = spool.frames.finish().parts
  assert.ok(parts.length === 1 && parts[0] instanceof File)
  assert.equal(parts[0].size, block + 10)
  assert.throws(() => spool.frames.add(Uint8Array.of(1), false, 3000))
  const movie = { width: 320, height: 240, avcC: Uint8Array.of(1, 66, 0, 30),
    audio: { channels: 2, samples: audio, asc: Uint8Array.of(17, 144), skip: 0 } }
  const expected = muxMp4({ ...movie, frames: ram })
  const actual = muxMp4({ ...movie, frames: spool.frames })
  assert.equal(actual.size, expected.size)
  assert.equal(Buffer.compare(Buffer.from(await actual.arrayBuffer()), Buffer.from(await expected.arrayBuffer())), 0)
  assert.equal(await exportSpool(id), undefined)
  assert.equal(files.size, 1)
  await spool.dispose()
  assert.equal(files.size, 0)
  const replacement = await exportSpool(id)
  assert.ok(replacement)
  await spool.dispose()
  assert.equal(files.size, 1)
  await replacement.dispose()
})

test("unsupported or refused storage leaves no new file and invalid names never reach OPFS", async t => {
  const { files, removed } = storage(t, { deny: true })
  files.set("unrelated", Uint8Array.of(1))
  assert.equal(await exportSpool("../unrelated"), undefined)
  await removeSpool("../unrelated")
  assert.equal(removed.length, 0)
  const id = crypto.randomUUID()
  assert.equal(await exportSpool(id), undefined)
  assert.deepEqual(removed, [rootName(id)])
  assert.deepEqual([...files.keys()], ["unrelated"])
  Object.defineProperty(navigator, "storage", { configurable: true, value: undefined })
  assert.equal(await exportSpool(id), undefined)
  await removeSpool(id)
})

test("a write with no progress fails closed, releases its lock and cannot mux", async t => {
  const { locks, files } = storage(t, { stall: true })
  const spool = await exportSpool(crypto.randomUUID())
  assert.ok(spool)
  spool.frames.add(Uint8Array.of(8), true, 3000)
  await assert.rejects(spool.seal(), /spool_write/)
  assert.equal(locks.size, 0)
  assert.throws(() => spool.frames.finish())
  await spool.dispose()
  assert.equal(files.size, 0)
})

test("retry after worker interruption only removes the requested file", async t => {
  const { locks, files, removed } = storage(t)
  const id = crypto.randomUUID()
  const first = await exportSpool(id)
  const second = await exportSpool(crypto.randomUUID())
  assert.ok(first && second)
  const removing = removeSpool(id)
  setTimeout(() => locks.delete(rootName(id)), 10)
  await removing
  assert.ok(removed.length > 1 && removed.every(n => n === rootName(id)))
  assert.equal(files.size, 1)
  second.frames.add(Uint8Array.of(5), true, 3000)
  await second.dispose()
  assert.equal(files.size, 0)
  await assert.rejects(second.seal())
})

test("Chrome offline: muxed OPFS Blob survives worker exit until revocation, then cleanup after termination",
  { skip: !existsSync(chromium.executablePath()), timeout: 90_000 }, async () => {
    const { build } = await import("esbuild")
    const js = await build({ stdin: { contents: [
      'export * from "./app/studio/_components/video/media/exportSpool.ts"',
      'export * from "./app/studio/_components/video/mp4.ts"',
    ].join("\n"), resolveDir: process.cwd() }, bundle: true, globalName: "mix", write: false })
    const browser = await chromium.launch({ headless: true,
      args: ["--disable-background-networking", "--disable-sync", "--disable-extensions", "--renderer-process-limit=2"] })
    try {
      const context = await browser.newContext({ offline: true, serviceWorkers: "block" })
      const url = "https://mix.invalid/"
      await context.route("**/*", route => route.request().url() === url
        ? route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Mix</title>" }) : route.abort())
      const page = await context.newPage()
      await page.goto(url)
      const code = js.outputFiles[0].text
      await page.addScriptTag({ content: code })
      const result = await page.evaluate(async code => {
        const { removeSpool } = (window as unknown as { mix: typeof import("../../app/studio/_components/video/media/exportSpool.ts") }).mix
        const root = await navigator.storage.getDirectory()
        const workerSource = [
          code,
          "onmessage = async ({ data: { id, cancel } }) => {",
          "try {",
          " const spool = await mix.exportSpool(id)",
          " if (!spool) throw Error('OPFS unavailable')",
          " const ram = new mix.SampleStore()",
          " const bytes = new Uint8Array(512)",
          " for (let n = 0; n < 9000; n++) {",
          "   bytes.fill(n)",
          "   spool.frames.add(bytes, n % 60 === 0, 3000)",
          "   ram.add(bytes, n % 60 === 0, 3000)",
          " }",
          " if (cancel) { postMessage({locked:true}); return }",
          " await spool.seal()",
          " const parts = spool.frames.finish().parts",
          " if (parts.length !== 1 || !(parts[0] instanceof File)) throw Error('not file backed')",
          " const movie = { width:320, height:240, avcC: Uint8Array.of(1,66,0,30) }",
          " postMessage({ blob:mix.muxMp4({...movie, frames:spool.frames}), ram:mix.muxMp4({...movie, frames:ram}) })",
          "} catch(e) { postMessage({error:String(e)}) } }",
        ].join("\n")
        const script = URL.createObjectURL(new Blob([workerSource], { type: "text/javascript" }))
        const run = async (id: string, cancel: boolean) => {
          const worker = new Worker(script)
          try {
            return await new Promise<{ blob: Blob, ram: Blob }>((resolve, reject) => {
              worker.onmessage = e => e.data.error ? reject(Error(e.data.error)) : resolve(e.data)
              worker.onerror = e => reject(Error(e.message))
              worker.postMessage({ id, cancel })
            })
          } finally { worker.terminate() }
        }
        const id = crypto.randomUUID(), interrupted = crypto.randomUUID()
        const name = (uuid: string) => "cv-mix-spool-v1-" + uuid + ".avc"
        const present = async (uuid: string) => root.getFileHandle(name(uuid)).then(() => true, error => {
          if (error.name === "NotFoundError") return false
          throw error
        })
        try {
          const { blob, ram } = await run(id, false)
          const movie = URL.createObjectURL(blob)
          try {
            await run(interrupted, true)
            await removeSpool(interrupted)
            const a = new Uint8Array(await (await fetch(movie)).arrayBuffer())
            const b = new Uint8Array(await ram.arrayBuffer())
            if (a.length !== b.length || a.some((byte, i) => byte !== b[i])) throw Error("bytes changed")
            if (!await present(id) || await present(interrupted)) throw Error("unexpected files")
          } finally { URL.revokeObjectURL(movie) }
          await removeSpool(id)
          return [blob.type, blob.size > 4 * 1024 * 1024, await present(id)]
        } finally {
          URL.revokeObjectURL(script)
          await Promise.all([removeSpool(id), removeSpool(interrupted)])
        }
      }, code)
      assert.deepEqual(result, ["video/mp4", true, false])
    } finally { await browser.close() }
  })
