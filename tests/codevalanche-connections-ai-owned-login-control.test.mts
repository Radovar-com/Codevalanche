import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import test from "node:test"
import { createCodevalancheDesktopOwnedLoginControl } from "../lib/desktop/codevalancheDesktopOwnedLoginControl.ts"

class LoginChild extends EventEmitter {
  stdout = new PassThrough()
  stderr = new PassThrough()
  kills = 0
  killResult = true
  kill() { this.kills++; return this.killResult }
  unref() {}
}

test("refused kill and close timeout retain ownership and a later close can reconcile it", async () => {
  const child = new LoginChild()
  child.killResult = false
  const control = createCodevalancheDesktopOwnedLoginControl(child, { timeoutMs: 5 })
  let closed = false
  void control.closed.then(() => { closed = true })
  const first = control.stopOwned()
  assert.equal(control.stopOwned(), first, "concurrent stop requests share one child operation")
  assert.equal(await first, false)
  assert.equal(child.kills, 1)
  assert.equal(closed, false)
  child.emit("exit", 2)
  assert.equal(await control.waitOwnedClosed(), false)
  const retry = control.stopOwned()
  child.emit("close", 2)
  assert.equal(await retry, true)
  assert.equal(child.kills, 2)
  assert.deepEqual(await control.closed, { exitCode: 2 })
})
test("a thrown child kill never certifies close", async () => {
  const child = new LoginChild()
  child.kill = () => { child.kills++; throw new Error("private child failure") }
  const control = createCodevalancheDesktopOwnedLoginControl(child, { timeoutMs: 5 })
  assert.equal(await control.stopOwned(), false)
  child.emit("close", null)
  assert.equal(await control.waitOwnedClosed(), true)
  assert.deepEqual(await control.closed, { exitCode: null })
  assert.equal(JSON.stringify(control).includes("private child failure"), false)
})
