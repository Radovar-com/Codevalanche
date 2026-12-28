import assert from "node:assert/strict"
import test from "node:test"
import fs from "node:fs"
import path from "node:path"
import vm from "node:vm"
import ts from "typescript"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
import { createCodevalancheDesktopUpdateInstallOwner } from "../../lib/desktop/updates/codevalancheDesktopUpdateInstallOwner.ts"
import { buildStudioDurableRendererPreferencesSeedScript } from "../../lib/codevalanche/studio/studioDurableRendererPreferencesSeed.ts"
import * as preferenceEvents from "../../lib/ui/codevalancheDurableRendererPreferenceEvents.ts"
import * as renamedStorage from "../../lib/ui/codevalancheRenamedWebStorage.ts"

registerRepositoryImportResolution()
const KEY = "codevalanche-studio:update-notice-dismissed"
const ROOT = path.resolve(import.meta.dirname, "../..")
function storage() {
  const values = new Map<string, string>()
  let failClear = false
  return { failOnClear: () => { failClear = true }, getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { if (failClear && value === "") throw Error("synthetic storage failure"); values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) } }
}
async function fixture(t: test.TestContext) {
  const localStorage = storage(), target = new EventTarget()
  Object.defineProperty(target, "localStorage", { value: localStorage })
  const globals = globalThis as unknown as Record<string, unknown>
  const previous = { window: globals.window, fetch: globals.fetch, dispatchEvent: globals.dispatchEvent }
  const durable: Record<string, string | null> = {}
  const requests: Array<Record<string, string | null>> = []
  globals.window = target
  globals.dispatchEvent = (event: Event) => target.dispatchEvent(event)
  globals.fetch = async (_url: string, init: RequestInit) => {
    const patch = JSON.parse(String(init.body)).rendererPreferences as Record<string, string | null>
    requests.push(patch)
    Object.assign(durable, patch)
    return new Response("{}")
  }
  const mirror = await import("../../app/studio/_components/containers/studioDurableUiStateClient.ts")
  const uninstall = mirror.installStudioDurableRendererPreferencesMirror()
  t.after(async () => {
    await mirror.flushStudioDurableWritesBeforeQuit()
    uninstall()
    globals.window = previous.window; globals.fetch = previous.fetch; globals.dispatchEvent = previous.dispatchEvent
  })
  const owner = createCodevalancheDesktopUpdateInstallOwner({
    publishActivity: async () => true,
    observeRestart: async () => ({ ok: false, error: "update_activity_running" }),
    launchInstall: async () => { throw Error("synthetic running work must never install") },
    launchOpen: async () => { throw Error("synthetic running work must never open installer") },
  })
  const source = fs.readFileSync(path.join(ROOT, "app/studio/_components/useCodevalancheDesktopUpdateInstallCoordinator.ts"), "utf8")
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const imports: Record<string, unknown> = {
    react: { useEffect: () => {}, useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read() },
    "@/lib/desktop/updates/codevalancheDesktopUpdateInstallOwner": { getCodevalancheDesktopUpdateInstallOwner: () => owner },
    "@/lib/desktop/codevalancheDesktopStagedInstallClient": {},
    "@/lib/desktop/codevalancheDesktopUpdateUiContract": {},
    "@/lib/desktop/updates/codevalancheDesktopUpdateStateOwner": {},
    "./useCodevalancheDesktopPowerActivity": {},
    "./useCodevalancheStudioMixUpdateGuard": { guardMixWork: (input: unknown) => input,
      useCodevalancheStudioMixUpdateGuard: () => ({ dialog: null, ask: async () => true, forget: () => {} }) },
    "@/lib/ui/codevalancheRenamedWebStorage.ts": renamedStorage,
    "@/lib/ui/codevalancheDurableRendererPreferenceEvents.ts": preferenceEvents,
  }
  const module = { exports: {} as { useCodevalancheDesktopUpdateInstallCoordinator?: (state: unknown) => { defer(version: string): void; request(version: string, action: "install", automatic?: boolean): Promise<{ outcome: string }> } } }
  new Function("require", "module", "exports", compiled)((id: string) => { assert.ok(id in imports, id); return imports[id] }, module, module.exports)
  const hook = module.exports.useCodevalancheDesktopUpdateInstallCoordinator!({ latestVersion: "2" })
  hook.defer("2")
  await mirror.flushStudioDurableWritesBeforeQuit()
  assert.equal(durable[KEY], "2", "the real Later writer first persists the deferral")
  return { localStorage, durable, requests, hook, flush: mirror.flushStudioDurableWritesBeforeQuit }
}

test("manual install clears an earlier Later choice in the durable mirror so a fresh boot cannot restore it", async t => {
  const f = await fixture(t)
  const result = await f.hook.request("2", "install")
  assert.equal(result.outcome, "blocked", "running work remains protected")
  assert.equal(f.localStorage.getItem(KEY), "", "the actual manual caller cleared its current-origin copy")
  await f.flush()
  const freshStorage = storage()
  const script = buildStudioDurableRendererPreferencesSeedScript(f.durable)
  if (script) vm.runInNewContext(script, { localStorage: freshStorage })
  assert.equal(freshStorage.getItem(KEY) ?? "", "", "a fresh origin must not regain the deferral overridden by the manual request")
})

test("an automatic request preserves Later across the durable mirror and a fresh boot", async t => {
  const f = await fixture(t)
  assert.equal((await f.hook.request("2", "install", true)).outcome, "deferred")
  await f.flush()
  assert.equal(f.requests.length, 1)
  assert.equal(f.localStorage.getItem(KEY), "2")
  const freshStorage = storage()
  vm.runInNewContext(buildStudioDurableRendererPreferencesSeedScript(f.durable)!, { localStorage: freshStorage })
  assert.equal(freshStorage.getItem(KEY), "2")
})

test("a failed local preference clear does not announce a durable clear that never happened", async t => {
  const f = await fixture(t)
  f.localStorage.failOnClear()
  assert.equal((await f.hook.request("2", "install")).outcome, "blocked")
  await f.flush()
  assert.equal(f.localStorage.getItem(KEY), "2")
  assert.equal(f.durable[KEY], "2")
  assert.equal(f.requests.length, 1)
})
