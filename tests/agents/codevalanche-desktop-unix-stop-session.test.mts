import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import test from "node:test"
import { CodevalancheDesktopCodexCliAppServerSession, type CodevalancheDesktopCodexCliAppServerChild } from "../../lib/desktop/codevalancheDesktopCodexCliAppServerProcess.ts"

class Root extends EventEmitter implements CodevalancheDesktopCodexCliAppServerChild {
  pid = 43214
  stdin = new PassThrough()
  stdout = new PassThrough()
  stderr = new PassThrough()
  kill() { queueMicrotask(() => this.emit("close")); return true }
}
function session(child: Root, stopGroup: () => Promise<boolean>) {
  return new CodevalancheDesktopCodexCliAppServerSession({
    executablePath: "/fixture/cli", args: [], cwd: "/fixture/project", env: {}, platform: "linux",
    child, terminateProcessTree: stopGroup, onNotification() {}, purpose: "metadata", installApplyPatchShim: false,
  })
}

test("a Unix root close cannot hide an unconfirmed group from the session owner", async () => {
  const root = new Root()
  const owned = session(root, async () => false)
  await assert.rejects(owned.dispose(), /process/i)
  assert.equal(owned.readClosureConfirmed(), false, "direct-root close is not group-exit evidence")
})

test("an already closed Unix root still retires its owned group before releasing the session", async () => {
  const root = new Root()
  let stops = 0
  const owned = session(root, async () => { stops++; return true })
  root.emit("close")
  await owned.dispose()
  assert.equal(stops, 1, "descendants can outlive the root and must still be stopped")
  assert.equal(owned.readClosureConfirmed(), true)
})

test("concurrent Unix disposal callers wait for the same group confirmation", async () => {
  const root = new Root()
  let release!: () => void
  const pendingGroup = new Promise<void>(resolve => { release = resolve })
  const owned = session(root, async () => { await pendingGroup; return true })
  const first = owned.dispose()
  root.emit("close")
  let secondReleased = false
  const second = owned.dispose().then(() => { secondReleased = true })
  await new Promise<void>(resolve => setImmediate(resolve))
  const releasedBeforeGroup = secondReleased
  release()
  await Promise.all([first, second])
  assert.equal(releasedBeforeGroup, false, "root close must not let a second caller outrun group teardown")
})
