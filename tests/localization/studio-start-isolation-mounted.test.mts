import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("P17: start, sidebar, title, activity and Settings recover independently, including while preparing a task", async t => {
  const bundle = await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB, "next/dynamic": "module.exports=()=>()=>null" },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/localization/codevalancheLocalizationRuntime": "exports.useCodevalancheTextDirection=()=> 'ltr'",
      "lib/codevalanche/errorReports/codevalancheErrorReports": "exports.recordCodevalancheError=()=>window.reports++",
      "app/studio/_components/CodevalancheStudioProjectTabBar": "exports.useCodevalancheStudioNewBarEnabled=()=>true",
      "app/studio/_components/CodevalancheStudioConversationSidebar": 'exports.CodevalancheStudioConversationSidebar=()=>window.part("sidebar")',
      "app/studio/_components/CodevalancheStudioRunningWorkNotice": 'exports.CodevalancheStudioRunningWorkNotice=()=>window.part("running-work")',
      "app/studio/_components/CodevalancheStudioMissingWorkspace": 'exports.CodevalancheStudioMissingWorkspace=()=>window.part("start")',
      "app/studio/_components/CodevalancheStudioSettingsDialog": "exports.CodevalancheStudioSettingsDialog=()=>null",
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioShellEmptyState as Empty} from "@/app/studio/_components/CodevalancheStudioShellEmptyState"
      import {CodevalancheStudioPanelBoundary as Boundary} from "@/app/studio/_components/CodevalancheStudioPanelBoundary"
      const ws={id:"project",name:"Synthetic"}, noop=()=>{}
      window.reports=0
      window.part=name=>{
        if(name===window.fault) throw Error("synthetic "+name)
        return <input aria-label={name}/>
      }
      function Title() { return window.part("title-bar") }
      function App(){
        const [state,update]=React.useState({fault:"",preparing:false,section:"general"})
        window.update=change=>update(prev=>({...prev,...change}))
        window.fault=state.fault
        return <Boundary name="route">
          <Empty selectedWorkspace={null} startRailWorkspace={ws} startScreenInUse={!state.preparing}
            workspaces={[ws]} sidebarWidth={240} getSidebarMaxWidth={()=>400} sidebarMinWidth={180}
            isConversationSidebarCollapsed={false} isConversationSidebarPresent={true} desktopTitleBar={<Title/>}
            isSettingsOpen={true} settingsWorkspace={ws} settingsSection={state.section} handleSettingsOpenChange={noop}
            renderSettingsDialog={()=>window.part("settings")} />
        </Boundary>
      }
      createRoot(document.getElementById("root")).render(<App/>)
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, bundle)
  page.setDefaultTimeout(5000)
  const update = (change: object) => page.evaluate(c => (window as any).update(c), change)
  const fallback = page.locator("[data-panel-error]")
  let count = 0
  for (const name of ["sidebar", "title-bar", "running-work", "settings", "start", "settings"]) {
    const preparing = count === 5
    await update({preparing})
    const part = page.getByLabel(name, {exact:true})
    await part.waitFor()
    const other = page.getByLabel(name === "start" ? "sidebar" : "start", {exact:true})
    if (!preparing) await other.fill("unsent")
    await update({fault:name})
    await fallback.first().waitFor()
    assert.equal(await fallback.getAttribute("data-panel-error"), name)
    if (!preparing) {
      await other.press("End")
      await page.keyboard.type(" words")
      assert.equal(await other.inputValue(), "unsent words")
    } else assert.equal(await page.getByRole("status").count(), 1)
    if (name === "settings") await update({fault:"", section:preparing ? "general" : "providers"})
    else {
      await update({fault:""})
      await fallback.getByRole("button").click()
    }
    await part.waitFor()
    assert.equal(await fallback.count(), 0)
    if (!preparing) assert.equal(await other.inputValue(), "unsent words")
    assert.equal(await page.evaluate(() => (window as any).reports), ++count)
  }
  assert.deepEqual(errors.filter(error => !error.includes("synthetic ")), [])
})
