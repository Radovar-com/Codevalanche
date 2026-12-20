import assert from "node:assert/strict"
import type test from "node:test"
import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"

export const collectGarbage: () => void = globalThis.gc ?? (() => {
  setFlagsFromString("--expose-gc")
  return runInNewContext("gc") as () => void
})()
const MiB = 1024 * 1024

export async function flood(t: test.TestContext, deliver: (chunk: Buffer) => void) {
  collectGarbage()
  const before = process.memoryUsage()
  for (let index = 0; index < 64; index++) deliver(Buffer.alloc(MiB, 120))
  const after = process.memoryUsage()
  await new Promise(resolve => setImmediate(resolve))
  collectGarbage()
  collectGarbage()
  const retained = process.memoryUsage()
  t.diagnostic(JSON.stringify({ chunks: 64, chunkBytes: MiB, before, after, retained }))
  return { heap: retained.heapUsed - before.heapUsed, arrays: retained.arrayBuffers - before.arrayBuffers }
}
export function bounded(memory: Awaited<ReturnType<typeof flood>>) {
  assert.ok(memory.heap < 16 * MiB, `retained heap grew by ${memory.heap} bytes`)
  assert.ok(memory.arrays < 16 * MiB, `retained buffers grew by ${memory.arrays} bytes`)
}
