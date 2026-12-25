import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test, { after, mock } from "node:test"
import type { CodevalancheDesktopSettingsFetch } from "../lib/desktop/settings/codevalancheDesktopSettingsClient.ts"
mock.module("../lib/config/environment.ts", { exports: { getEnvironment: () => Object.freeze({ NODE_ENV: "test" }) } })
mock.module("../lib/observability/logger.ts", { exports: {
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
} })
mock.module("../lib/desktop/codevalancheDesktopModelsRouteCache.ts", { exports: {
  retireCodevalancheDesktopModelsRouteStaleAnswers: () => {},
} })
const { createDefaultCodevalancheDesktopSettings, exportCodevalancheDesktopSettingsForBackup } =
  await import("../lib/desktop/codevalancheDesktopSettings.ts")
const { executeCodevalancheDesktopSettingsGet, executeCodevalancheDesktopSettingsPut } =
  await import("../compat/motor-node/workspace-activity-git/codevalancheDesktopSettingsApiContract.mts")
const { fetchCodevalancheDesktopSettings, saveCodevalancheDesktopSettings,
  readObservedCodevalancheDesktopSettingsFileDamage, resetCodevalancheDesktopSettingsRevisionForTesting } =
  await import("../lib/desktop/settings/codevalancheDesktopSettingsClient.ts")
const fixtureBase = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-settings-damage-"))
after(() => fs.rm(fixtureBase, { recursive: true, force: true }))
const DAMAGED = '{"schemaVersion":"1.0.0","providers":[{"providerId":"fixture"'
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
async function waitForDelivery(gate: Promise<void>, signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason
  await new Promise<void>((resolve, reject) => {
    const abort = () => reject(signal?.reason ?? new DOMException("Aborted", "AbortError"))
    signal?.addEventListener("abort", abort, { once: true })
    void gate.then(() => { signal?.removeEventListener("abort", abort); resolve() }, reject)
  })
}
async function delayedPutCase(input: { customBase: boolean; corruptAfterCommit: boolean }) {
  const root = await fs.mkdtemp(path.join(fixtureBase, "put-ack-"))
  const settingsPath = path.join(root, "settings.json")
  const initial = createDefaultCodevalancheDesktopSettings()
  if (input.customBase) initial.notifications = { ...initial.notifications, sound: !initial.notifications.sound }
  await fs.writeFile(settingsPath, exportCodevalancheDesktopSettingsForBackup(initial))
  const io = {
    env: { CODEVALANCHE_DESKTOP_SETTINGS_PATH: settingsPath },
    readText: (file: string) => { assert.equal(file, settingsPath); return fs.readFile(file, "utf8") },
    writeText: async (file: string, text: string) => {
      assert.equal(file, settingsPath)
      persistenceWrites++
      await fs.writeFile(file, text)
    },
    ensureDir: async () => {},
  }
  let persistenceWrites = 0, puts = 0
  const respond = (result: Awaited<ReturnType<typeof executeCodevalancheDesktopSettingsGet>>) => ({
    ok: result.statusCode >= 200 && result.statusCode < 300, status: result.statusCode,
    json: async () => structuredClone(result),
  })
  const ordinary: CodevalancheDesktopSettingsFetch = async (_url, init) => {
    assert.equal(init?.method, "GET")
    return respond(await executeCodevalancheDesktopSettingsGet(io))
  }
  resetCodevalancheDesktopSettingsRevisionForTesting()
  const base = await fetchCodevalancheDesktopSettings(ordinary, { attempts: 1 })
  assert.equal(base.ok, true)
  assert.equal(readObservedCodevalancheDesktopSettingsFileDamage(), false)
  const committed = deferred<Awaited<ReturnType<typeof executeCodevalancheDesktopSettingsPut>>>(), delivery = deferred<void>()
  let putSignal: AbortSignal | undefined
  const transport: CodevalancheDesktopSettingsFetch = async (_url, init) => {
    assert.equal(init?.method, "PUT")
    puts++
    putSignal = init?.signal
    const result = await executeCodevalancheDesktopSettingsPut({ ...io,
      expectedRevision: init.headers?.["x-codevalanche-settings-revision"], body: JSON.parse(init.body!),
      // One synthetic writer; external corruption occurs only AFTER this returns.
      withWriteLock: async perform => perform(),
    })
    assert.equal(result.ok, true)
    committed.resolve(result)
    return { ...respond(result), json: async () => {
      await waitForDelivery(delivery.promise, init?.signal)
      return structuredClone(result)
    } }
  }
  const pending = saveCodevalancheDesktopSettings({ ...base.settings,
    notifications: { ...base.settings.notifications, sound: !base.settings.notifications.sound } },
    transport, { expectedRevision: base.revision, attempts: 1 })
  try {
    const serverCommit = await committed.promise
    assert.notEqual(serverCommit.revision, base.revision, "the single CAS-checked PUT really changed the persisted document")
    assert.equal(persistenceWrites, 1)
    if (input.corruptAfterCommit) await fs.writeFile(settingsPath, DAMAGED)
    const newer = await fetchCodevalancheDesktopSettings(ordinary, { attempts: 1 })
    assert.equal(newer.loadState, input.corruptAfterCommit ? "invalid_file" : "file")
    assert.equal(readObservedCodevalancheDesktopSettingsFileDamage(), input.corruptAfterCommit)
    assert.equal(putSignal?.aborted, false)
    delivery.resolve()
    const receipt = await pending
    assert.equal(receipt.ok, true, "the committed older PUT keeps its truthful outcome")
    assert.equal(receipt.loadState, "file")
    const disk = await executeCodevalancheDesktopSettingsGet(io)
    assert.equal(disk.loadState, input.corruptAfterCommit ? "invalid_file" : "file")
    assert.equal(puts, 1)
    assert.equal(persistenceWrites, 1)
    const observed = { baseRevision: base.revision, committedRevision: serverCommit.revision,
      newerRevision: newer.revision, newerLoadState: newer.loadState,
      diskLoadState: disk.loadState, receiptLoadState: receipt.loadState,
      damageFlagAfterReceipt: readObservedCodevalancheDesktopSettingsFileDamage(), puts, persistenceWrites }
    await fs.writeFile(path.join(root, "observed-synthetic.json"), JSON.stringify(observed, null, 2))
    return observed
  } finally {
    delivery.resolve()
    await pending
    resetCodevalancheDesktopSettingsRevisionForTesting()
  }
}

test("a late committed PUT must not clear newer file damage when fallback revision equals its default base", async (t) => {
  const observed = await delayedPutCase({ customBase: false, corruptAfterCommit: true })
  t.diagnostic(JSON.stringify(observed))
  assert.notEqual(observed.newerRevision, null, "the real invalid GET still carries a fallback-document revision")
  assert.equal(observed.newerRevision, observed.baseRevision)
  assert.equal(observed.damageFlagAfterReceipt, true,
    "a newer damaged-file observation must survive a delayed earlier healthy PUT receipt")
})

test("the existing receipt guard keeps newer damage when fallback revision differs from the custom base", async () => {
  const observed = await delayedPutCase({ customBase: true, corruptAfterCommit: true })
  assert.notEqual(observed.newerRevision, observed.baseRevision)
  assert.equal(observed.damageFlagAfterReceipt, true)
})

test("a normal committed PUT and newer healthy read remain healthy when the receipt is delayed", async () => {
  const observed = await delayedPutCase({ customBase: false, corruptAfterCommit: false })
  assert.equal(observed.newerRevision, observed.committedRevision)
  assert.equal(observed.damageFlagAfterReceipt, false)
})