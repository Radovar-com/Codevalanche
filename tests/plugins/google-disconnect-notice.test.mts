import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("Google disconnect warns before a possible shared sign-out", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: { "app/studio/settings/_components/CodevalancheVercelSettings": "exports.CodevalancheVercelSettings=()=>null" },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { TooltipProvider } from "@/components/ui/tooltip"
      import { CodevalancheDesktopSettingsPluginsSection as Plugins } from "@/app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection"
      import { installCodevalancheLocalizationSource, refreshCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
      installCodevalancheLocalizationSource(async () => ({ settings:{uiLocale:"en",timeFormat:"system"},writable:false }))
      const entries = ["gmail","google-drive","calendar"].map(id => ({
        id, name:id, sourceLabel:"Lab", kind:"mcp", iconId:"generic", description:"",
        origin:"catalog", enabled:true, effectiveEnabled:true, workspaceOverride:null, builtinToolNames:[],
        harnesses:["codex"], harnessManaged:false, catalogId:null, pluginDir:null, mcp:{type:"http",url:"https://fixture.invalid/"+id,headerNames:[]}
      }))
      window.__writes = 0
      window.fetch = async (url, init) => {
        if (init?.method && init.method !== "GET") window.__writes++
        return Response.json({
          ok:true, workspaceId:"lab", platform:"win32", catalog:[], registry:{claudeMcpAuthority:false,imports:{claudeCode:null,codex:null},entries},
          connectors:{storeAvailable:true, pendingConnectorIds:[], items:entries.map(({id})=>({
            entryId:id,connectorId:id,state:"connected",accountLabel:null,connectedAt:"2026-01-01T00:00:00Z"
          }))}
        })
      }
      refreshCodevalancheLocalization().then(() => {
        createRoot(document.getElementById("root")).render(<TooltipProvider>
          <Plugins workspaceId="lab" workspaceName="Lab" fetchImpl={window.fetch} />
        </TooltipProvider>)
        window.__ready = true
      })
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  await page.getByTestId("codevalanche-plugins-tab-mcps").click()
  for (const id of ["gmail", "google-drive", "calendar"]) {
    await page.getByRole("button", { name: id, exact: true }).click()
    await page.getByTestId("codevalanche-plugin-details-disconnect").click()
    const dialog = page.getByTestId("codevalanche-plugins-row-action-confirm")
    assert.equal((await dialog.innerText()).includes("Google Cloud project"), id !== "calendar")
    assert.equal(await page.evaluate(() => (window as any).__writes), 0)
    await dialog.getByRole("button", { name: "Cancel" }).click()
    await page.getByRole("button", { name: "Close details", exact: true }).click()
  }
  assert.equal(await page.evaluate(() => (window as any).__writes), 0)
  assert.deepEqual(errors, [])
})
