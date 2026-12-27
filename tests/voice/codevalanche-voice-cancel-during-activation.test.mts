import { readVoiceSettings } from "../../lib/generated/contracts/workspace-routes/settings-reads.ts"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { after, before, test } from "node:test"
import * as voiceModel from "../../app/studio/settings/_components/codevalancheDesktopSettingsVoiceSectionModel.ts"
import { CODEVALANCHE_VOICE_MODEL_VARIANTS as variants } from "../../lib/codevalanche/voice/codevalancheVoiceModelCatalog.ts"
import { createHookHost, deferred, loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"

// The real section, with only React's scheduling, the network and the parts of
// the page that do not speak to the engine substituted.
const file = "app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection.tsx"
const [first, second, third] = variants.map(variant => variant.id) as [string, string, string]
const installed = variants.map(variant => ({ modelId: variant.id, sizeBytes: variant.sizeBytes, installedAt: "2026-01-01T12:00:00Z" }))
const statusOf = (id: string) => ({
  ok: true, available: true, destination: "local", engineLabel: "test", engineKind: "local", unavailableReason: null,
  variants, installed, activeModelId: id, selectedModelId: id, localEngineResidency: "running", providerRouteAvailable: false, jobs: [],
})
const settle = async () => { for (let turn = 0; turn < 5; turn += 1) await new Promise(resolve => setImmediate(resolve)) }

const globals = globalThis as { window?: unknown }
const originalWindow = globals.window
before(() => {
  globals.window = { addEventListener() {}, removeEventListener() {}, dispatchEvent() {}, setInterval: () => 0, clearInterval() {} }
})
after(() => { globals.window = originalWindow })

/** The engine carries an action out when it arrives; the test decides when, and how, it answers. */
function engine() {
  const actions: { action: string; modelId: string; answer: (response?: Response) => void; lose: () => void }[] = []
  const state = { active: third, actions, reads: 0, extra: {}, holdReads: null as null | ReturnType<typeof deferred>[] }
  const request = async (_url: string, init: { method: string; body?: string }) => {
    if (init.method === "GET") {
      state.reads += 1
      const seen = { ...statusOf(state.active), ...state.extra }
      if (state.holdReads) { const gate = deferred(); state.holdReads.push(gate); await gate.promise }
      return Response.json(seen)
    }
    const { action, modelId } = JSON.parse(init.body!)
    const answered = deferred<Response>()
    if (action === "activate") state.active = modelId
    const own = statusOf(state.active)
    actions.push({ action, modelId, answer: response => answered.resolve(response ?? Response.json(own)), lose: () => answered.reject(new Error("connection lost")) })
    return answered.promise
  }
  const specifiers = [...readFileSync(file, "utf8").matchAll(/from "([^"]+)"/g)].map(match => match[1]!)
  let route = "local"
  let react: any
  const Section = loadWholeModule(file, {
    ...Object.fromEntries(specifiers.map(name => [name, {}])),
    react: new Proxy({}, { get: (_target, name) => (react as any)[name], has: () => true, ownKeys: () => Object.keys(react), getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }) }),
    "../../../../lib/client-runtime/codevalancheRouteRequest.ts": { requestCodevalancheRoute: request },
    "../../../../lib/generated/contracts/workspace-routes/settings-reads.ts": { readVoiceSettings },
    "./codevalancheDesktopSettingsVoiceSectionModel": voiceModel,
    "@/lib/desktop/voice/codevalancheDesktopVoiceSettings": { normalizeCodevalancheDesktopVoiceSettings: () => ({ route, cloudFallback: false }) },
    "@/lib/ui/keyboard-shortcuts.ts": { listCodevalancheKeyboardShortcuts: () => [], resolveCodevalancheKeyboardPlatform: () => "other" },
    "@/lib/ui/codevalancheKeymapRuntime": { useCodevalancheKeymap: () => ({}) },
    "@/app/studio/settings/_components/ApiKeysSection": { useCodevalancheDesktopApiKeys: () => ({ status: "loading" }) },
    "@/app/studio/_components/useCodevalancheVoiceSystemVoices": { useCodevalancheVoiceSystemVoices: () => [] },
    "@/lib/desktop/codevalancheDesktopSecretsClient": { CODEVALANCHE_DESKTOP_SECRET_PROVIDERS: [] },
    "@/lib/localization/codevalancheSettingsLocalization": { createCodevalancheSettingsMessage: (key: string) => ({ key }) },
  }).CodevalancheDesktopSettingsVoiceSection
  /** One opening of the page. */
  const open = () => {
    const host = createHookHost()
    const view = () => { react = host.react; return host.render(() => Section({ voiceSettings: { route } })).props }
    view()
    return {
      view, close: () => host.dispose(),
      choose: (id: string) => view().onOffer("activate", id),
      shown: () => voiceModel.buildCodevalancheVoiceEngineView(view().status, "local").rows.find(row => row.isActive)?.variant.id,
    }
  }
  return { state, open, setRoute: (next: string) => { route = next } }
}

test("cancelling a download does not wait for an engine that is still starting", async () => {
  const { state, open } = engine()
  const page = open()
  await settle()
  page.choose(first)
  await settle()
  page.view().onOffer("cancel", second)
  await settle()
  assert.deepEqual(state.actions.map(entry => [entry.action, entry.modelId]), [["activate", first], ["cancel", second]], "the download stops at the click")
  state.actions[1]!.answer()
  state.actions[0]!.answer()
  await settle()
  assert.equal(page.shown(), first)
  assert.deepEqual([...page.view().pendingModelIds], [])
  page.close()
})

test("a partial voice receipt keeps the valid catalog visible while the section rechecks", async () => {
  const { state, open } = engine()
  const page = open()
  try {
    await settle()
    assert.equal(page.shown(), third)
    state.holdReads = []
    page.view().onOffer("cancel", second)
    await settle()
    state.actions[0]!.answer(Response.json({ ...statusOf(first), installed: [{ modelId: first }] }))
    await settle()
    assert.ok(page.view().error)
    assert.equal(page.shown(), third)
    assert.equal(state.holdReads.length, 1)
    assert.equal(page.view().inventoryIncomplete, true)
    page.view().onOffer("cancel", second)
    await settle()
    assert.equal(state.actions.length, 1)
    for (const gate of state.holdReads) gate.resolve(undefined)
    await settle()
    assert.ok(page.view().error)
    assert.equal(page.shown(), third)
  } finally { page.close() }
})

test("first incomplete voice read shows confirmed installs without accepting offers until a full retry", async () => {
  for (const broken of [
    { variants: [...variants, { ...variants[0], id: "broken", sizeBytes: -1 }] },
    { installed: [...installed, { ...installed[0], modelId: 7 }] },
    { jobs: [{ modelId: "broken", phase: "future" }] },
  ]) {
    const { state, open } = engine()
    state.extra = broken
    const page = open()
    try {
      await settle()
      const input = page.view()
      assert.equal(input.status, null)
      assert.ok(input.error)
      assert.equal(input.inventoryIncomplete, true)
      const view = voiceModel.buildCodevalancheVoiceEngineView(input.status, "local", input.installedPreview)
      assert.deepEqual(view.installedSummary.rows.map(row => row.modelId), installed.map(row => row.modelId))
      assert.equal(view.installedSummary.totalLabel, null)
      assert.equal(view.statusLine, null)
      assert.deepEqual(view.rows, [])
      input.onOffer("remove", first)
      await settle()
      assert.equal(state.actions.length, 0)
      state.extra = {}
      page.view().onRetryLoad()
      await settle()
      assert.equal(page.shown(), third)
      assert.equal(page.view().inventoryIncomplete, false)
      assert.equal(page.view().installedPreview, undefined)
      assert.equal(page.view().error, null)
    } finally { page.close() }
  }
})

test("incomplete voice refresh keeps the last full result read-only and restores offers after recovery", async () => {
  const { state, open } = engine()
  const page = open()
  try {
    await settle()
    const old = page.view().status
    state.extra = { installed: [installed[0], { modelId: "new" }] }
    page.view().onRetryLoad()
    await settle()
    assert.ok(page.view().error)
    assert.equal(page.view().status, old)
    assert.equal(page.view().installedPreview, undefined)
    assert.equal(page.view().inventoryIncomplete, true)
    page.view().onOffer("cancel", first)
    await settle()
    assert.equal(state.actions.length, 0)
    state.extra = {}
    page.view().onRetryLoad()
    await settle()
    page.view().onOffer("cancel", first)
    await settle()
    assert.equal(state.actions.length, 1)
    state.actions[0]!.answer()
    await settle()
  } finally { page.close() }
})
