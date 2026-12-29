import test, { type TestContext } from "node:test"
import assert from "node:assert/strict"
import { exportSpool } from "./exportSpool.ts"

// The window only exposes createWritable. Delay consuming the argument until the
// next task to catch reuse of SampleStore's block before the write completes.
function storage(t: TestContext, rejectWrite = false) {
  const name = crypto.randomUUID()
  const key = "cv-mix-spool-v1-" + name + ".avc"
  const parts: Uint8Array<ArrayBuffer>[] = []
  let present = false, open = false, aborted = false
  const root = {
    async getFileHandle(k: string, opt?: { create: boolean }) {
      assert.equal(k, key)
      if (!present && !opt?.create) throw new DOMException("", "NotFoundError")
      present = true
      return {
        async createWritable() {
          open = true
          return {
            async write(data: Uint8Array) {
              await new Promise(resolve => setImmediate(resolve))
              if (rejectWrite) throw new Error("quota")
              parts.push(data.slice())
            },
            async abort() { aborted = true; open = false },
            async close() { open = false },
          }
        },
        async getFile() { assert.ok(!open); return new File(parts, k) },
      }
    },
    async removeEntry(k: string) { assert.equal(k, key); assert.ok(!open); present = false },
  }
  const old = Object.getOwnPropertyDescriptor(navigator, "storage")
  Object.defineProperty(navigator, "storage", { value: { getDirectory: async () => root }, configurable: true })
  Object.defineProperty(globalThis, "document", { value: {}, configurable: true })
  t.after(() => {
    Reflect.deleteProperty(globalThis, "document")
    if (old) Object.defineProperty(navigator, "storage", old)
    else Reflect.deleteProperty(navigator, "storage")
  })
  return { name, state: () => ({ present, open, aborted }) }
}

test("layered export waits for window writes and the final short block survives muxing", async t => {
  const { name, state } = storage(t)
  const spool = await exportSpool(name)
  assert.ok(spool)
  const block = new Uint8Array(2 * 1024 * 1024).fill(13)
  spool.frames.add(block, true, 3000)
  spool.frames.add(Uint8Array.of(42), false, 3000)
  await spool.seal()
  assert.deepEqual(state(), { present: true, open: false, aborted: false })
  const bytes = new Uint8Array(await spool.frames.finish().parts[0].arrayBuffer())
  assert.equal(bytes.length, block.length + 1)
  assert.equal(bytes[0], 13)
  assert.equal(bytes.at(-1), 42)
  assert.equal(await exportSpool(name), undefined)
  await spool.dispose()
  assert.ok(!state().present)
})

test("quota failure cannot publish an incomplete window export", async t => {
  const { name, state } = storage(t, true)
  const spool = await exportSpool(name)
  assert.ok(spool)
  spool.frames.add(Uint8Array.of(7), true, 3000)
  await assert.rejects(spool.seal(), /quota/)
  assert.throws(() => spool.frames.finish())
  await spool.dispose()
  assert.deepEqual(state(), { present: false, open: false, aborted: true })
})

test("cancelling a window export releases the writer before removing the file", async t => {
  const { name, state } = storage(t)
  const spool = await exportSpool(name)
  assert.ok(spool)
  spool.frames.add(new Uint8Array(2 * 1024 * 1024), true, 3000)
  await Promise.all([spool.dispose(), spool.dispose()])
  await assert.rejects(spool.seal())
  assert.deepEqual(state(), { present: false, open: false, aborted: true })
})
