import assert from "node:assert/strict"
import childProcess from "node:child_process"
import { syncBuiltinESMExports } from "node:module"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { ensureCodevalancheDesktopPrivateDirectory as ensure } from "../../lib/desktop/codevalancheDesktopPrivateDirectory.ts"

test("512 concurrent cold private-folder preparations share one ACL worker; hundreds of warm children inherit", { skip: process.platform !== "win32", timeout: 30_000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "private-stress-"))
  const original = childProcess.spawn
  let workers = 0
  childProcess.spawn = ((...args: Parameters<typeof original>) => { workers++; return original(...args) }) as typeof original
  syncBuiltinESMExports()
  try {
    const directory = path.join(root, "private")
    const coldAt = performance.now()
    const cold = await Promise.all(Array.from({ length: 512 }, () => ensure(directory)))
    const coldMs = performance.now() - coldAt
    assert.equal(new Set(cold).size, 1)
    assert.equal(workers, 1, "cold callers must share a single native ACL operation")
    const warmAt = performance.now()
    await Promise.all(Array.from({ length: 512 }, () => ensure(directory)))
    const warmMs = performance.now() - warmAt, childrenAt = performance.now()
    await Promise.all(Array.from({ length: 512 }, (_, i) => ensure(path.join(directory, `child-${i}`))))
    assert.equal(workers, 1, "neither warm reuse nor fresh children launch PowerShell")
    t.diagnostic(JSON.stringify({ coldCallers: 512, coldMs: Math.round(coldMs), warmCallers: 512, warmMs: Math.round(warmMs), children: 512, childrenMs: Math.round(performance.now() - childrenAt), workers }))
  } finally {
    childProcess.spawn = original; syncBuiltinESMExports()
    await rm(root, { recursive: true, force: true })
  }
})
