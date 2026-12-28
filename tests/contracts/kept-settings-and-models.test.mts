import assert from "node:assert/strict"
import { join } from "node:path"
import test from "node:test"
import type * as OnboardingActions from "../../app/studio/_components/onboarding/codevalancheOnboardingActions.ts"
import { readStudioChatModelDiscoveryCache, resolveStudioChatBootstrapModels } from "../../app/studio/_components/containers/studioChatModelDiscovery.ts"
import { loadRecipes, saveRecipes } from "../../lib/recipes/codevalancheRecipes.ts"
import { readCodevalancheDesktopLocalAiReply } from "../../lib/ui/settings/codevalancheDesktopLocalAiReply.ts"
import "../helpers/codevalancheLocalizationTestBundles.mts"
import { loadLocalModule, REPO_ROOT } from "../components/codevalancheOnboardingCardFixture.mts"

const { readCodevalancheOnboardingImportEvidence, setCodevalancheOnboardingImportAutosync } =
  loadLocalModule(join(REPO_ROOT, "app/studio/_components/onboarding/codevalancheOnboardingActions.ts")) as typeof OnboardingActions

test("one unreadable saved recipe hides only itself, and a later save does not erase it", () => {
  let stored = ""
  const storage = { getItem: () => stored, setItem: (_: string, value: string) => { stored = value } }
  const good = { id: "a", name: "A", text: "do a" }
  const newer = { id: "b", name: "B", text: "do b", schedule: "daily" }
  stored = JSON.stringify({ format: "codevalanche-recipes", version: 2, recipes: [good, newer] })
  assert.deepEqual(loadRecipes(storage, []), [good])
  const added = { id: "c", name: "C", text: "do c" }
  saveRecipes(storage, [good, added])
  assert.deepEqual(loadRecipes(storage, []), [good, added])
  assert.deepEqual(JSON.parse(stored).recipes.at(-1), newer)
  stored = JSON.stringify({ format: "codevalanche-recipes", version: 2, recipes: [newer] })
  assert.throws(() => loadRecipes(storage, []), "nothing readable is still said, never shown as an empty list")
})

test("a broken row in the saved model list does not stop the first screen", t => {
  const values = new Map<string, string>()
  const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (key: string) => values.get(key) ?? null } })
  t.after(() => before ? Object.defineProperty(globalThis, "localStorage", before) : Reflect.deleteProperty(globalThis, "localStorage"))
  const save = (over: object) => values.set("codevalanche-studio:model-discovery:v3:desktop", JSON.stringify({
    type: "chat/setModelDiscovery", status: "live", fallbackReason: null, defaultModelId: "m1", models: [{ id: "m1", label: "One" }], ...over }))
  const open = () => resolveStudioChatBootstrapModels({ desktopModeEnabled: true, webFallbackModels: [], webFallbackDefaultModelId: "" })
  save({ models: [null, { id: 4 }, { id: "m1", label: "One" }], providerCatalogs: [null] })
  assert.deepEqual(open(), { models: [{ id: "m1", label: "One" }], selectedModelId: "m1", status: "live" })
  assert.deepEqual(readStudioChatModelDiscoveryCache(true)?.providerCatalogs, [])
  save({ status: "ready" })
  assert.equal(open().status, "loading", "a state no screen knows is not shown as an answer")
})

test("a local model reply keeps its readable models, settings and folders", () => {
  const model = { modelId: "m", label: "M" }, sha = "a".repeat(64)
  const status = { catalog: [null, { id: "x" }, { id: "s", models: [model, null, { modelId: 3 }] }], installedModels: [], installedModelIds: [] }
  const setting = { tag: "t", label: "T", binding: { modelId: "m", artifactSha256: sha }, settings: {} }
  const store = { directoryName: "d", root: "/d", usage: { totalBytes: 3 } }
  const reply = readCodevalancheDesktopLocalAiReply({ ok: true, status,
    modelRuntimeSettings: [setting, { ...setting, binding: null }, { ...setting, settings: undefined }],
    legacyStores: [store, { directoryName: "e", root: "/e" }], storeUsage: { root: "/m", exists: true },
    hardware: { agentModels: { m: 1 } }, runtime: { status: "error", error: "down", recoveryReason: {} },
    inferenceRuntime: { status: "missing", installProgress: { percent: "12" } } })
  assert.deepEqual(reply.status?.catalog.flatMap(section => section.models), [model])
  assert.deepEqual(reply.modelRuntimeSettings, [setting])
  assert.deepEqual(reply.legacyStores, [store])
  assert.equal(reply.storeUsage, undefined, "missing sizes are not shown as 0 B")
  assert.equal(reply.hardware?.agentModels, undefined)
  assert.deepEqual([reply.runtime?.status, reply.runtime?.error, reply.runtime?.recoveryReason], ["error", null, null])
  assert.equal(reply.inferenceRuntime?.installProgress, null)
})

test("one unreadable app or past import does not empty the import step", async () => {
  const source = { sourceId: "codex", label: "Codex", installed: true, available: true, unavailableReason: null, conversationCount: 2 }
  const run = { id: "r", sourceId: "codex", messagesImported: 1 }
  const answer = async (url: Parameters<typeof fetch>[0]) => Response.json(String(url).includes("status")
    ? { ok: true, autosync: { enabled: true }, history: [run, { id: 4 }] }
    : { ok: true, sources: [source, { sourceId: 4 }] })
  const read = await readCodevalancheOnboardingImportEvidence(answer)
  assert.equal(read.state, "read")
  assert.deepEqual(read.sources.map(row => row.sourceId), ["codex"])
  assert.equal(read.autosyncEnabled, true)
  const refused = await readCodevalancheOnboardingImportEvidence(async () => Response.json({ ok: false, error: "The folder is locked." }, { status: 500 }))
  assert.equal(refused.state, "failed")
  assert.ok(refused.error)
})

test("background import that stayed off is not reported as turned on", async () => {
  const answer = async () => Response.json({ ok: true, autosync: { enabled: false } })
  assert.equal((await setCodevalancheOnboardingImportAutosync(true, answer)).ok, false)
  assert.equal((await setCodevalancheOnboardingImportAutosync(false, answer)).ok, true)
})
