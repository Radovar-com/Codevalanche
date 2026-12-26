// "Your AIs" > the PC's AI programs. The programs are read by asking each one for its version, which takes seconds
// (/api/codevalanche-desktop/providers/qualification). Until that first answer nothing has failed. The real page is
// mounted; only window.fetch and the native owners behind it are replaced.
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
  bindCodevalancheDesktopModelsAuthorityProfileScope("fixture")
  window.__snapshot={presentation:{configuredConnectionInventory:{generation:"1",entries:[],sources:{accounts:"current"}}}}
  const failed=()=>new Response("{}",{status:503,headers:{"content-type":"application/json"}})
  window.fetch=url=>String(url).includes("/providers/qualification")?new Promise(resolve=>{window.__fail=()=>resolve(failed())}):Promise.resolve(failed())
  createRoot(document.getElementById("root")).render(<Active active><AiConnectionsSettings connectionsProfileKey="fixture" model={null} settings={null}
    isLoading={false} isSaving={false} error={null} notice={null} onProviderSave={async()=>{}} onProviderOrderChange={async()=>{}} onProviderConnect={()=>{}} onOpenAbout={()=>{}}/></Active>)
  window.__ready=true
` })

test("the PC's AI programs say Checking until the first read ends, and only then that it failed", async t => {
  const { page } = await openCodevalancheChromiumBundle(t, await script, {})
  page.setDefaultTimeout(8000)
  const programs = page.getByTestId("ai-connections-runtime-setup")
  const failed = programs.getByText("The action could not be completed. Try again from this connection.")
  await programs.waitFor()
  await page.waitForFunction("typeof window.__fail==='function'")
  assert.equal(await failed.count(), 0, "nothing has failed while the first read is running")
  await programs.getByText("Checking").first().waitFor()
  await page.evaluate("window.__fail()")
  await failed.waitFor()
})
