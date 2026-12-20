import "../_helpers/codevalancheTestSandboxIsolate.mts"

/**
 * Lot G — G2 (REL-26): a process generation lock whose release failed does not
 * lock its own process out until a restart.
 *
 * Release deleted the lock directory once and swallowed any error. One EBUSY
 * or EPERM (an antivirus scan, an indexer holding owner.json) left the lock in
 * place, owned by this process's live pid and generation, so every later
 * acquire in the same process (voice engine install, local model actions) was
 * refused as "busy" until the app restarted. Nothing was logged.
 *
 * Now release retries, a release that still fails is logged, and this process
 * may reclaim a lock carrying the nonce of an acquisition it already released.
 * A lock held by a live acquisition of this process is still busy.
 *
 * `node:fs` is wrapped so the deletion can be made to fail on purpose; the
 * mock has to be installed before the lock module loads.
 */
import assert from "node:assert/strict"
import * as realFsNamespace from "node:fs"
import os from "node:os"
import path from "node:path"
import test, { before, mock } from "node:test"

const realFs = realFsNamespace.default
let failingRemovals = 0
let failForever = false
let failTarget = ""
const rmSync = ((target: realFsNamespace.PathLike, options?: realFsNamespace.RmOptions) => {
  if (failTarget && path.resolve(String(target)) === failTarget && (failForever || failingRemovals > 0)) {
    failingRemovals -= 1
    throw Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${String(target)}'`), { code: "EBUSY" })
  }
  return realFs.rmSync(target, options)
}) as typeof realFs.rmSync
const { default: _default, ...namedFs } = realFsNamespace
mock.module("node:fs", {
  defaultExport: { ...realFs, rmSync },
  namedExports: { ...namedFs, rmSync },
})

let lock: typeof import("../../lib/runtime/processGenerationLock.ts")
before(async () => {
  lock = await import("../../lib/runtime/processGenerationLock.ts")
})

function lockPath(t: import("node:test").TestContext, name: string): string {
  const root = realFs.mkdtempSync(path.join(os.tmpdir(), `cv-rel26-${name}-`))
  t.after(() => {
    failTarget = ""
    failForever = false
    failingRemovals = 0
    realFs.rmSync(root, { recursive: true, force: true })
  })
  return path.join(root, "engine.lock")
}

test("a release that fails once is retried, and the lock is gone", (t) => {
  const target = lockPath(t, "retry")
  const release = lock.acquireProcessGenerationLock({ lockPath: target, busyCode: "rel26_busy" })
  failTarget = path.resolve(target)
  failingRemovals = 1
  release()
  assert.equal(realFs.existsSync(target), false, "the lock directory was removed on a retry")
  const again = lock.acquireProcessGenerationLock({ lockPath: target, busyCode: "rel26_busy" })
  again()
})

test("after a release that keeps failing, the same process can take the lock again", (t) => {
  const target = lockPath(t, "reclaim")
  const release = lock.acquireProcessGenerationLock({ lockPath: target, busyCode: "rel26_busy" })
  failTarget = path.resolve(target)
  failForever = true
  release()
  assert.equal(realFs.existsSync(target), true, "the deletion failed, so the lock is still on disk")
  failForever = false
  failTarget = ""
  const again = lock.acquireProcessGenerationLock({ lockPath: target, busyCode: "rel26_busy" })
  again()
  assert.equal(realFs.existsSync(target), false)
})

test("a lock held by a live acquisition of this same process is still busy", (t) => {
  const target = lockPath(t, "held")
  const release = lock.acquireProcessGenerationLock({ lockPath: target, busyCode: "rel26_busy" })
  try {
    assert.throws(() => lock.acquireProcessGenerationLock({ lockPath: target, busyCode: "rel26_busy" }), /rel26_busy/)
  } finally {
    release()
  }
})
