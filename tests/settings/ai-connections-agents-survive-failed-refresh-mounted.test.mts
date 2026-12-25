// "Your AIs" reads the agents this PC can add (Kimi Code, Grok Build...) with its programs, and reads them again
// after every sign-in, sign-out or update. The engine answers {ok:true,agents:[...]}
// (desktop/src-tauri/src/native_route_extensions/acp_connections.rs, `offers`). The real page is mounted; only
// window.fetch and the native owners behind it are replaced.
import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const script = buildCodevalancheChromiumBundle({ stubsByModule: {
  "app/studio/settings/_components/SettingsProviderCatalogState": "exports.useCodevalancheSettingsProviderCatalogSnapshot=()=>window.__snapshot;",
  "app/studio/settings/_components/aiConnectionsClientOwner": "const empty=Object.freeze([]),owner={subscribe:()=>()=>{},read:()=>empty,isAvailable:()=>true};exports.getAiConnectionsClientOwner=()=>owner;exports.activateAiConnectionsClientProfile=()=>{};exports.refreshAiConnectionsClientInventory=async()=>true;exports.refreshAiConnectionsClientModels=()=>{};",
  "app/studio/settings/_components/aiConnectionsPendingIntentJournal": "exports.createAiConnectionsPendingIntentJournal=()=>({});",
  "app/studio/settings/_components/aiConnectionsManagedBrowserActions": "exports.createAiConnectionsManagedBrowserActions=()=>({restorePendingIntents:async()=>{}});",
}, entry: `
  import React from "react"
  import {createRoot} from "react-dom/client"
  import {bindCodevalancheDesktopModelsAuthorityProfileScope} from "@/lib/desktop/codevalancheDesktopModelsAuthoritySnapshot"
  import {AiConnectionsSettings} from "@/app/studio/settings/_components/AiConnectionsSettings"
  import {CodevalancheDesktopSettingsSectionActivityProvider as Active} from "@/app/studio/settings/_components/codevalancheDesktopSettingsSectionActivity"
  import {publishCodevalancheDesktopProviderRuntimeChanged} from "@/app/studio/settings/_components/codevalancheDesktopProviderRuntimeEvents"
  bindCodevalancheDesktopModelsAuthorityProfileScope("fixture")
  window.__snapshot={presentation:{configuredConnectionInventory:{generation:"1",entries:[],sources:{accounts:"current"}}}}
  window.__reads=0
  window.__agents="good"
  window.fetch=async url=>{
    if(!String(url).includes("/providers/acp/connections"))return new Response("{}",{status:503,headers:{"content-type":"application/json"}})
    window.__reads+=1
    if(window.__agents==="refused")return new Response("{}",{status:503,headers:{"content-type":"application/json"}})
    if(window.__agents==="offline")throw new TypeError("Failed to fetch")
    const agents=window.__agents==="fewer"?[]:[{id:"kimi-code",label:"Kimi Code",version:"1.0.0"}]
    return Response.json({ok:true,agents})
  }
  window.__changed=()=>publishCodevalancheDesktopProviderRuntimeChanged()
  createRoot(document.getElementById("root")).render(<Active active><AiConnectionsSettings connectionsProfileKey="fixture" model={null} settings={null}
    isLoading={false} isSaving={false} error={null} notice={null} onProviderSave={async()=>{}} onProviderOrderChange={async()=>{}} onProviderConnect={()=>{}} onOpenAbout={()=>{}}/></Active>)
  window.__ready=true
` })

test("Your AIs explains a system configuration conflict only for the affected Codex catalog", async t => {
  const { page } = await openCodevalancheChromiumBundle(t, await script, {})
  page.setDefaultTimeout(8000)
  const notice = page.getByTestId("settings-ai-codex-catalog-configuration")
  await page.getByTestId("settings-ai-add").waitFor()
  const publish = async (providerId: string, error: string | null) => {
    const before = await page.evaluate("window.__reads") as number
    await page.evaluate(`window.__snapshot.presentation.providerCatalogs=[${JSON.stringify({
      providerId, error, state: error ? "error" : "fresh", modelCount: 0,
    })}];window.__changed()`)
    await page.waitForFunction(`window.__reads>${before}`)
  }
  await publish("codex", "host_config_isolation_failed")
  await notice.waitFor()
  assert.match(await notice.innerText(), /Codex/u)
  assert.doesNotMatch(await notice.innerText(), /host_config|settings\.aiConnections/u)
  await publish("codex", null)
  await notice.waitFor({ state: "hidden" })
  await publish("anthropic-cli", "host_config_isolation_failed")
  assert.equal(await notice.count(), 0)
})

for (const failure of ["refused", "offline"] as const) {
  test(`the agents this PC can add stay offered after a refresh that is ${failure}`, async t => {
    const { page } = await openCodevalancheChromiumBundle(t, await script, {})
    page.setDefaultTimeout(8000)
    const refresh = async (mode: string) => {
      const before = await page.evaluate("window.__reads") as number
      await page.evaluate(`window.__agents=${JSON.stringify(mode)};window.__changed()`)
      await page.waitForFunction(`window.__reads===${before + 1}`)
      await page.evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))")
    }
    await page.getByTestId("settings-ai-add").click()
    const agent = page.getByText("Kimi Code").first()
    await agent.waitFor()
    await refresh(failure)
    assert.equal(await agent.isVisible(), true, "a read that failed does not take the agent away")
    // An answer that no longer lists it does.
    await refresh("fewer")
    await agent.waitFor({ state: "hidden" })
  })
}
