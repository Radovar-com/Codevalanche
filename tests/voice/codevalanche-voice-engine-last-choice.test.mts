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
  const actions: { modelId: string; answer: (response?: Response) => void; lose: () => void }[] = []
  const state = { active: third, actions, reads: 0, holdReads: null as null | ReturnType<typeof deferred>[] }
  const request = async (_url: string, init: { method: string; body?: string }) => {
    if (init.method === "GET") {
      state.reads += 1
      const seen = statusOf(state.active)
      if (state.holdReads) { const gate = deferred(); state.holdReads.push(gate); await gate.promise }
      return Response.json(seen)
    }
    const { modelId } = JSON.parse(init.body!)
    const answered = deferred<Response>()
    state.active = modelId
    const own = statusOf(modelId)
    actions.push({ modelId, answer: response => answered.resolve(response ?? Response.json(own)), lose: () => answered.reject(new Error("connection lost")) })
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

test("two quick choices reach the engine in order, and the page shows the last one", async () => {
  const { state, open } = engine()
  const page = open()
  await settle()
  page.choose(first)
  page.choose(second)
  await settle()
  assert.deepEqual(state.actions.map(action => action.modelId), [first], "the second waits for the first answer")
  assert.deepEqual([...page.view().pendingModelIds], [first, second])
  state.actions[0]!.answer()
  await settle()
  state.actions[1]!.answer()
  await settle()
  assert.equal(state.active, second)
  assert.equal(page.shown(), second)
  assert.deepEqual([...page.view().pendingModelIds], [])
  page.close()
})

test("a choice that failed keeps its message, and the page shows the engine really in use", async () => {
  for (const how of ["refused", "lost"] as const) {
    const { state, open } = engine()
    const page = open()
    await settle()
    page.choose(first)
    await settle()
    if (how === "lost") state.actions[0]!.lose()
    else state.actions[0]!.answer(Response.json({ ok: false, error: "busy" }, { status: 503 }))
    await settle()
    assert.equal(state.active, first, "the engine had already changed")
    assert.equal(page.shown(), first, how)
    assert.ok(page.view().error, `${how}: the message stays`)
    page.close()
  }
})

test("a failed choice does not stop the one behind it", async () => {
  const { state, open } = engine()
  const page = open()
  await settle()
  page.choose(first)
  page.choose(second)
  await settle()
  state.actions[0]!.lose()
  await settle()
  assert.equal(state.actions[1]?.modelId, second)
  state.actions[1]!.answer()
  await settle()
  assert.equal(page.shown(), second)
  page.close()
})

test("a status read that began before the choice cannot put the old engine back", async () => {
  const { state, open } = engine()
  const page = open()
  await settle()
  page.choose(first)
  await settle()
  state.active = third
  state.holdReads = []
  page.view().onRetryLoad()
  await settle()
  state.active = first
  state.actions[0]!.answer()
  await settle()
  for (const gate of state.holdReads) gate.resolve(undefined)
  await settle()
  assert.equal(page.shown(), first)
  assert.equal(page.view().isLoading, false)
  page.close()
})

test("reopening the page, or another destination, while a choice is on its way ends on the engine in use", async () => {
  for (const how of ["reopened", "destination"] as const) {
    const { state, open, setRoute } = engine()
    let page = open()
    await settle()
    page.choose(first)
    await settle()
    state.active = third // the engine has not carried it out yet
    if (how === "reopened") { page.close(); page = open() }
    else { setRoute("groq"); page.view() }
    await settle()
    assert.equal(page.shown(), third)
    state.active = first
    state.actions[0]!.answer()
    await settle()
    assert.equal(page.shown(), first, how)
    page.close()
  }
})
