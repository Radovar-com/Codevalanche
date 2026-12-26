import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { resolveCodevalancheDesktopCodexActivationIntent } from "../../app/studio/_components/codevalancheStudioSettingsCodexHelpers.ts"
import { buildCodevalancheDesktopSettingsWithProviderPatch as patchProvider } from "../../app/studio/_components/codevalancheDesktopSettingsPanelModel.ts"
import { resolveCodevalancheDesktopSubscriptionActivation, resolveCodevalancheDesktopSubscriptionSettingsMutation } from "../../lib/desktop/codevalancheDesktopSubscriptionActivation.ts"

const provider = { providerId: "codex", enabled: true, activation: "enabled", hiddenModelIds: ["hidden-model"] }
const disabled = { ...provider, enabled: false, activation: "disabled" }
const base = (row: typeof provider) => ({ settings: { providers: [row] } }) as unknown as Parameters<typeof patchProvider>[0]

test("Confirmed primary sign-out leaves the shared subscription available to other accounts", () => {
  const confirmed = { ok: true, error: null, auth: { providerId: "codex", status: "not_signed_in", authenticated: false } }
  const signOut: (action: "codex_logout", receipt: typeof confirmed | null) => ReturnType<typeof resolveCodevalancheDesktopCodexActivationIntent>
    = resolveCodevalancheDesktopCodexActivationIntent
  const after = (receipt: typeof confirmed | null) => {
    const intent = signOut("codex_logout", receipt)
    if (!intent) return provider
    const mutation = resolveCodevalancheDesktopSubscriptionSettingsMutation({
      activation: resolveCodevalancheDesktopSubscriptionActivation({ intent, runtimeAuthenticated: false }),
      settingsAuthorityAvailable: true, currentlyEnabled: true, currentActivation: "enabled",
    })
    return mutation.kind === "persist" ? patchProvider(base(provider), "codex", mutation).providers[0] : provider
  }
  assert.deepEqual(after(null), disabled)
  assert.deepEqual(after({ ...confirmed, ok: false }), disabled)
  assert.deepEqual(after({ ...confirmed, auth: { ...confirmed.auth, status: "error" } }), disabled)
  assert.deepEqual(after({ ...confirmed, auth: { ...confirmed.auth, authenticated: true } }), disabled)
  assert.deepEqual(after(confirmed), provider)
})

const script = buildCodevalancheChromiumBundle({ stubsByModule: {
  "app/studio/settings/_components/SettingsProviderCatalogState": "exports.useCodevalancheSettingsProviderCatalogSnapshot=()=>window.snapshot",
  "app/studio/settings/_components/AiConnectionsSection": "exports.AiConnectionsSection=props=>{window.section=props;return null}",
  "app/studio/settings/_components/aiConnectionsClientOwner": `
    const empty = Object.freeze([]), owner = { subscribe: () => () => {}, read: () => empty, isAvailable: () => true,
      run: async (_, action) => ({ operationId: "fixture", ...await action() }) }
    exports.getAiConnectionsClientOwner = () => owner
    exports.activateAiConnectionsClientProfile = () => {}
    exports.refreshAiConnectionsClientInventory = async () => true
    exports.refreshAiConnectionsClientModels = () => window.events.push("models")`,
  "app/studio/settings/_components/aiConnectionsPendingIntentJournal": "exports.createAiConnectionsPendingIntentJournal=()=>({read:()=>[],put(){},remove(){}})",
  "app/studio/settings/_components/aiConnectionsAuthenticationAction": "exports.createAiConnectionsAuthenticationAction=()=>async()=>({state:'completed'})",
  "app/studio/settings/_components/aiConnectionApiActions": "exports.createAiConnectionApiActions=()=>({available:false})",
  "lib/desktop/codevalancheDesktopModelsAuthoritySnapshot": "exports.readCodevalancheDesktopModelsAuthorityProfileScope=()=>window.scope",
  "lib/localization/codevalancheSettingsLocalization": "exports.translateCodevalancheSettings=k=>k;exports.translateCodevalancheSettingsMessage=m=>m.key;exports.createCodevalancheSettingsMessage=key=>({key})",
  "lib/desktop/codevalancheDesktopSecretsClient": "exports.CODEVALANCHE_DESKTOP_SECRET_PROVIDERS=[];exports.isCodevalancheDesktopConnectionsAvailableFromGlobal=()=>false",
}, entry: `
  import React from "react"
  import { createRoot } from "react-dom/client"
  import { AiConnectionsSettings } from "@/app/studio/settings/_components/AiConnectionsSettings"
  import { describeAiConnectionPage } from "@/app/studio/settings/_components/aiConnectionPageModel"
  window.openFixture = (kind, auth, observation, rejectSave) => {
    window.scope = "fixture"
    window.events = []
    window.saves = []
    const axis = state => ({ state, freshness: "current" })
    const managed = kind === "managed_account"
    const connectionId = "cvconn_55555555-5555-4555-8555-555555555555"
    const entry = { connectionId, kind, driverId: "codex", harnessId: "codex", label: "Example", method: "official_login",
      profileId: managed ? "acct_abcdef12" : null, legacyConnectionId: null, configurationRevision: null, modelReferences: [],
      managedConfiguration: { revision: 1, enabledForNewRuns: true }, stateVector: { freshness: "current", mutationState: "idle",
        activationId: null, credentialRef: null, configuration: axis("saved"), install: axis("installed"), auth: axis(auth),
        policy: axis("allowed"), probe: axis("untested"), credential: { saved: axis("missing"), loaded: axis("not_loaded") } } }
    window.snapshot = { presentation: { configuredConnectionInventory: { generation: "1", entries: [entry] } } }
    window.fetch = async (url, init) => {
      if (!String(url).includes("/connections/" + (managed ? "login" : "native-setup"))) return new Response(null, { status: 503 })
      const body = JSON.parse(init.body)
      const flow = { configuredConnectionId: body.configuredConnectionId, flowId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", canCancel: false, error: null }
      window.events.push(body.action + ":" + (body.source ?? body.harnessId))
      if (window.changeProfile) window.scope = "another-fixture"
      return Response.json(managed
        ? { ok: true, error: null, flow: { ...flow, harnessId: body.harnessId, profileId: entry.profileId, state: "completed" } }
        : { ok: true, error: null, setup: { ...flow, source: body.source, state: "observed", observation, execution: "existing_route", repair: null } })
    }
    const row = { providerId: "codex", enabled: false, activation: "disabled", endpointValue: "", secretRefName: "", pinnedModelId: "", modelVisibilityOptions: [] }
    const cli = { cliId: "codex", state: "installed", executablePath: "/fixture/codex", compatibility: { kind: "supported" } }
    const save = async change => {
      if (rejectSave) throw new Error("settings_revision_conflict")
      await Promise.resolve()
      window.saves.push(change)
      window.events.push("saved")
    }
    window.actions = () => window.section?.actionsForConnection(entry) ?? []
    window.runSignIn = async () => {
      const page = describeAiConnectionPage(entry, window.actions())
      const action = page.empty?.action ?? page.primaries[0]
      return { result: await action?.run(), saves: window.saves, events: window.events }
    }
    createRoot(document.getElementById("root")).render(<AiConnectionsSettings connectionsProfileKey={window.scope}
      model={{ canSave: true, providerRows: [row], providerOrder: [] }} settings={{ providers: [row], providerOrder: [] }}
      runtimeInventory={{ providers: [{ cli }] }} isLoading={false} isSaving={false} onProviderSave={save} />)
  }
  window.__ready = true
` })

async function openOfflineFixture(t: import("node:test").TestContext) {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const context = await browser.newContext({ offline: true, serviceWorkers: "block" })
  const unexpected: string[] = []
  await context.route("**/*", route => { unexpected.push("unexpected request"); return route.abort() })
  const local = await context.newPage()
  t.after(() => assert.deepEqual(unexpected, []))
  return openCodevalancheChromiumBundle(t, await script, { page: local, browser, origin: "https://codevalanche-component.test" })
}

for (const [kind, auth, observation, rejectSave] of [
  ["native_account", "missing", "authenticated", false],
  ["managed_account", "missing", "authenticated", false],
  ["native_account", "authenticated", "authenticated", false],
  ["native_account", "missing", "unknown", false],
  ["native_account", "missing", "authenticated", true],
] as const) test(`Subscription sign-in for ${kind} from ${auth} with ${observation}, save refused ${rejectSave}`, async t => {
  const { page, errors } = await openOfflineFixture(t)
  await page.evaluate(`window.openFixture("${kind}", "${auth}", "${observation}", ${rejectSave})`)
  await page.waitForFunction("window.actions().some(action => action.id.startsWith('reconnect'))")
  assert.deepEqual(await page.evaluate("window.saves"), [])
  const { result, saves, events } = await page.evaluate("window.runSignIn()") as {
    result?: { state: string }, saves: Parameters<typeof patchProvider>[2][], events: string[]
  }
  assert.deepEqual(errors, [])
  assert.equal(result?.state, rejectSave ? "failed" : "completed")
  const restored = observation === "authenticated" && !rejectSave
  const start = kind === "managed_account" ? "start:codex" : "start:codex-primary"
  assert.deepEqual(events, restored ? [start, "saved", "models"] : rejectSave ? [start, "models"] : [start])
  assert.equal(saves.length, restored ? 1 : 0)
  if (restored) assert.deepEqual(patchProvider(base(disabled), "codex", saves[0]!).providers[0], provider)
})

test("A different profile at completion cannot re-enable the previous Codex route", async t => {
  const { page, errors } = await openOfflineFixture(t)
  await page.evaluate('window.openFixture("native_account", "missing", "authenticated", false)')
  await page.waitForFunction("window.actions().some(action => action.id.startsWith('reconnect'))")
  await page.evaluate("window.changeProfile = true")
  const { result, saves, events } = await page.evaluate("window.runSignIn()") as {
    result: { state: string }, saves: unknown[], events: string[]
  }
  assert.deepEqual(errors, [])
  assert.equal(result.state, "failed")
  assert.deepEqual(saves, [])
  assert.deepEqual(events, ["start:codex-primary", "models"])
})
