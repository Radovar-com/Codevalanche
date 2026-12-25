import assert from "node:assert/strict"
import test from "node:test"
import {
  readCodevalancheWebStorageItem, readRenamedWebStorageValue, writeCodevalancheWebStorageItem,
} from "../../lib/ui/codevalancheRenamedWebStorage.ts"
import {
  readCodevalancheHostPressureHidden, writeCodevalancheHostPressureHidden,
} from "../../app/studio/_components/codevalancheHostLoadModel.ts"
import { focusDesktopVoiceMedia } from "../../app/studio/_components/codevalancheVoiceNeuralActivityClient.ts"

function memoryStorage(refuse: { read?: boolean; write?: boolean } = {}) {
  const values = new Map<string, string>()
  return {
    values,
    getItem(key: string) {
      if (refuse.read) throw new Error("blocked")
      return values.get(key) ?? null
    },
    setItem(key: string, value: string) {
      if (refuse.write) throw new Error("QuotaExceededError")
      values.set(key, value)
    },
  }
}

test("a best-effort storage write answers whether the storage took it", () => {
  const storage = memoryStorage()
  assert.equal(writeCodevalancheWebStorageItem(storage, "k", "v"), true)
  assert.equal(storage.values.get("k"), "v")
  assert.equal(writeCodevalancheWebStorageItem(memoryStorage({ write: true }), "k", "v"), false)
  assert.equal(writeCodevalancheWebStorageItem(null, "k", "v"), false)
  assert.equal(writeCodevalancheWebStorageItem(() => { throw new Error("SecurityError") }, "k", "v"), false,
    "touching blocked localStorage is a refused write, not a throw")
})

test("a best-effort storage read is absent when storage is missing or refuses", () => {
  const storage = memoryStorage()
  storage.values.set("k", "v")
  assert.equal(readCodevalancheWebStorageItem(storage, "k"), "v")
  assert.equal(readCodevalancheWebStorageItem(() => storage, "k"), "v")
  assert.equal(readCodevalancheWebStorageItem(storage, "missing"), null)
  assert.equal(readCodevalancheWebStorageItem(memoryStorage({ read: true }), "k"), null)
  assert.equal(readCodevalancheWebStorageItem(() => undefined, "k"), null)
  assert.equal(readCodevalancheWebStorageItem(() => { throw new Error("SecurityError") }, "k"), null)
})

test("a renamed key still reads its legacy value when the promotion write is refused", () => {
  const storage = memoryStorage({ write: true })
  storage.values.set("creator.example", "42")
  const value = readRenamedWebStorageValue({ storage, key: "codevalanche.example", validate: raw => Number(raw) })
  assert.equal(value, 42)
  assert.equal(storage.values.has("codevalanche.example"), false)
})

test("hiding the machine-load warning survives a storage that refuses the write", () => {
  const refusing = memoryStorage({ write: true })
  assert.doesNotThrow(() => writeCodevalancheHostPressureHidden(refusing, "pc", { mode: "untilClear" }))
  assert.equal(readCodevalancheHostPressureHidden(refusing, "pc"), null)
  const storage = memoryStorage()
  writeCodevalancheHostPressureHidden(storage, "pc", { mode: "untilClear" })
  assert.deepEqual(readCodevalancheHostPressureHidden(storage, "pc"), { mode: "untilClear" })
})

function fakeView() {
  const timers: (() => void)[] = []
  const view = {
    setTimeout(run: () => void) { timers.push(run); return timers.length },
    clearTimeout() {},
    addEventListener() {},
    removeEventListener() {},
  } as unknown as Window
  return { view, timers }
}
const settle = () => new Promise(resolve => setImmediate(resolve))

test("media focus renews after a lost request and stops when the host refuses it", async () => {
  const lost = fakeView()
  const releaseLost = focusDesktopVoiceMedia(lost.view, (async () => { throw new Error("offline") }) as never)
  await settle()
  assert.equal(lost.timers.length, 1, "a lost request is renewed again")
  releaseLost()

  const refused = fakeView()
  const releaseRefused = focusDesktopVoiceMedia(refused.view, (async () => new Response("", { status: 404 })) as never)
  await settle()
  assert.equal(refused.timers.length, 0, "a refusal stops renewing")
  releaseRefused()

  const unsupported = fakeView()
  const releaseUnsupported = focusDesktopVoiceMedia(unsupported.view,
    (async () => Response.json({ supported: false })) as never)
  await settle()
  assert.equal(unsupported.timers.length, 0, "an unsupported host stops renewing")
  releaseUnsupported()

  const held = fakeView()
  const releaseHeld = focusDesktopVoiceMedia(held.view, (async () => Response.json({ supported: true })) as never)
  await settle()
  assert.equal(held.timers.length, 1, "a held focus is renewed")
  releaseHeld()
})
