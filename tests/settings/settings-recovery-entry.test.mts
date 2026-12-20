import test from "node:test"
import assert from "node:assert/strict"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("Studio routes settings recovery through Settings only, and clears the entry after a healthy read", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "components/ui/icons": CODEVALANCHE_ICON_STUB,
      "lib/localization/codevalancheSettingsLocalization": "exports.translateCodevalancheSettings = key => key",
      "lib/desktop/settings/codevalancheDesktopSettingsClient": `
        exports.readObservedCodevalancheDesktopSettingsFileDamage = () => window.damaged
        exports.subscribeToCodevalancheDesktopSettingsFileDamage = f => {window.notify = f; return () => {}}
        exports.restoreCodevalancheDesktopDamagedSettings = () => {window.resets++; return Promise.resolve({ok:false})}
      `,
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheDamagedSettingsBanner} from "@/app/studio/_components/CodevalancheDamagedSettingsNotice"
      window.resets=0
      window.damaged=false
      window.addEventListener("codevalanche-studio-open-settings", ev => window.opened=ev.detail.section)
      createRoot(document.getElementById("root")).render(<CodevalancheDamagedSettingsBanner/>)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script)
  page.setDefaultTimeout(4000)
  await page.waitForFunction(()=>typeof Reflect.get(window,"notify")==="function")
  const action=page.getByTestId("codevalanche-settings-recovery-open")
  assert.equal(await action.count(),0)
  const damage=(value:boolean)=>page.evaluate(value=>{
    Reflect.set(window,"damaged",value)
    Reflect.get(window,"notify")()
  },value)
  await damage(true)
  await action.click()
  assert.equal(await page.getByTestId("codevalanche-damaged-settings-notice").count(),0)
  assert.deepEqual(await page.evaluate(()=>[Reflect.get(window,"opened"),Reflect.get(window,"resets")]),["providers",0])
  await damage(false)
  await action.waitFor({state:"detached"})
  assert.deepEqual(errors,[])
})
