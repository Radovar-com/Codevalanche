import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

type Fixture = Window & { show(workspace: string): void; finish(): void; chosen?: string }

test("plugin picker clears a failed project and hides the previous project's options while loading", async t => {
  const pickerModule = "app/studio/_components/CodevalancheStudioComposerPluginPicker.tsx"
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/localization/codevalancheSettingsLocalization": "exports.translateCodevalancheSettings = key => key",
      "lib/localization/codevalancheLocalizationRuntime": "exports.useCodevalancheTextDirection = () => 'ltr'; exports.readCodevalancheTextDirection = () => 'ltr'",
    },
    entry: `
      import React from "react"
      import { flushSync } from "react-dom"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioComposerPluginPicker as Picker } from "@/${pickerModule}"
      const root = createRoot(document.getElementById("root"))
      window.show = workspaceId => flushSync(() => root.render(<Picker harness="codex" workspaceId={workspaceId}
        close={()=>{}} onSelect={value => { window.chosen = value }} />))
      window.fetch = async url => {
        const workspaceId = new URL(String(url), location.origin).searchParams.get("workspaceId")
        if (workspaceId === "offline") return Response.json({ok:false})
        if (workspaceId === "second") await new Promise(resolve => { window.finish = resolve })
        const entry = { id:"fixture",effectiveEnabled:true,kind:"mcp",name:workspaceId,mcp:{},harnesses:["codex"] }
        return Response.json({ok:true,workspaceId,registry:{entries:[entry]},launch:{codex:{enabledEntryIds:["fixture"]}}})
      }
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  page.setDefaultTimeout(4000)
  const show = (name: string) => page.evaluate(name => (window as Fixture).show(name), name)
  await show("offline")
  assert.deepEqual(errors, [])
  await page.getByRole("alert").waitFor()
  await show("first")
  const first = page.getByRole("button", { name: "first" })
  await first.waitFor()
  await show("second")
  await page.waitForFunction(() => typeof (window as Fixture).finish === "function")
  assert.equal(await first.count(), 0)
  await page.evaluate(() => (window as Fixture).finish())
  await page.getByRole("button", { name: "second" }).click()
  assert.equal(await page.evaluate(() => (window as Fixture).chosen), "@second ")
  assert.deepEqual(errors, [])
})
