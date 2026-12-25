import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { withAiConnectionsApiKeyRoute } from "../../app/studio/settings/_components/aiConnectionsApiKeyRoute.ts"
import type { CodevalancheConfiguredConnection } from "../../lib/ai/codevalancheConfiguredConnections.ts"
import { buildAiConnectionsOffers } from "../../app/studio/settings/_components/aiConnectionsOffers.ts"

test("unrunnable_cloud_is_not_offered_for_chat", () => {
  const unexpected = async (): Promise<never> => { throw new Error("unexpected connection operation") }
  const ids = buildAiConnectionsOffers({
    entries: [], clis: [], localRows: [], apiAvailable: true,
    createApi: unexpected, managedLogin: unexpected, nativeSetup: unexpected, configureLocal: unexpected,
  }).map(offer => offer.id)
  assert.ok(ids.includes("api:grok"))
  assert.ok(ids.includes("api:anthropic"))
  assert.ok(!ids.includes("api:openai-compatible-cloud"))
  assert.ok(!ids.includes("api:meta"))
})

test("verified keys only enable providers with a chat route", async () => {
  const saved: string[] = []
  const drivers = ["meta", "openai-compatible-cloud", "grok"]
  const route = withAiConnectionsApiKeyRoute({
    entries: () => drivers.map(driverId => ({
      driverId, kind: "api_key",
      stateVector: { probe: { state: "verified" }, credential: { saved: { state: "saved" } }, policy: { state: "allowed" } },
    } as unknown as CodevalancheConfiguredConnection)),
    rows: () => drivers.map(providerId => ({
      providerId, enabled: false, endpointValue: "", secretRefName: "", pinnedModelId: "", modelVisibilityOptions: [],
    })),
    save: async change => { saved.push(change.providerId) },
  })
  await route.reconcile()
  assert.deepEqual(saved, ["grok"])
})

test("saved_cloud_connection_explains_chat_availability", async t => {
  const script = await buildCodevalancheChromiumBundle({ stubsByModule: {
    "app/studio/settings/_components/SettingsProviderCatalogState": "exports.useCodevalancheSettingsProviderCatalogSnapshot=()=>null;",
    "app/studio/settings/_components/AiConnectionModelsOptions": "exports.AiConnectionModelsOptions=()=> 'model options';exports.AiConnectionCustomModels=()=> 'custom models';",
    "app/studio/settings/_components/AiConnectionsSection": `
      const R = require("react")
      exports.AiConnectionsSection = props => R.createElement("section", null,
        ["meta", "openai-compatible-cloud", "grok"].map(driverId => {
          const entry = { kind:"api_key", driverId, connectionId:"test-" + driverId, modelReferences:[], stateVector:{mutationState:"idle", credentialRef:{version:1}, credential:{saved:{state:"saved"}}, probe:{state:"verified"}} }
          return R.createElement("div", {key:driverId, "data-testid":driverId}, props.modelsContent(entry))
        }))
    `,
    "lib/localization/codevalancheSettingsLocalization": "exports.translateCodevalancheSettings=k=>k;exports.translateCodevalancheSettingsMessage=m=>m.key;exports.createCodevalancheSettingsMessage=key=>({key});",
  }, entry: `
    import React from "react"
    import {createRoot} from "react-dom/client"
    import {AiConnectionsSettings} from "@/app/studio/settings/_components/AiConnectionsSettings"
    window.fetch = () => new Promise(() => {})
    createRoot(document.getElementById("root")).render(
      <AiConnectionsSettings connectionsProfileKey={null} model={null} settings={null} isLoading={false}
        isSaving={false} error={null} notice={null} onProviderSave={async()=>{}}
        onProviderOrderChange={async()=>{}} onProviderConnect={()=>{}} onOpenAbout={()=>{}}/>)
    window.__ready = true
  ` })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  for (const id of ["meta", "openai-compatible-cloud"]) {
    assert.equal(await page.getByTestId(id).textContent(), "settings.aiConnections.chatUnavailable")
  }
  assert.match(await page.getByTestId("grok").textContent() ?? "", /model options/)
  assert.deepEqual(errors, [])
})
