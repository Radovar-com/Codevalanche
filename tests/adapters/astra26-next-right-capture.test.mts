import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {settled} from "../_helpers/codevalancheSettledPage.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Browser keeps the address and annotate action in place while a local screenshot is pending",async t=>{
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{
      "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioBrowserPanelModel":"exports.CodevalancheStudioBrowserMoreMenu=()=>null",
      "app/studio/_components/CodevalancheStudioBrowserLocalServersHome":"exports.CodevalancheStudioBrowserLocalServersHome=()=>null",
    },
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioBrowserToolbar} from "@/app/studio/_components/CodevalancheStudioBrowserPanelView"
      window.fetch=()=>{throw Error("unexpected request")}
      window.actions=[]
      function App(){
        const [busy,capture]=React.useState(false)
        window.done=()=>capture(false)
        const url="http://localhost:4123/preview"
        return <><CodevalancheStudioBrowserToolbar activeBrowserUrl={url} committedBrowserUrl={url}
          displayedBrowserAddress={url} canReload canGoBack canGoForward
          isActiveBrowserUrlLocal suggestions={[]} showSuggestions={false}
          isCapturingScreenshot={busy} inspectorMode={null} annotationBlockedReason={null}
          problemsBadge={{total:0,count:0,severity:null}} isProblemsPanelOpen={false}
          onBack={()=>{window.actions.push("back")}}
          onForward={()=>{window.actions.push("forward")}}
          onReload={()=>window.actions.push("reload")}
          onAddressChange={()=>{}} onAddressFocusChange={()=>{}} onNavigateAddress={()=>{}}
          onChooseSuggestion={()=>{}} onToggleProblems={()=>{}} onTakeScreenshot={()=>{window.actions.push("capture");capture(true)}}
          onToggleAnnotate={()=>window.actions.push("annotate")} onCopyLink={()=>{}}
          onOpenExternally={()=>window.actions.push("external")} onNewTab={()=>{}}/>
          <p className="p-3 text-platform-label text-[var(--cv-fg)]">Local preview</p></>
      }
      createRoot(document.getElementById("root")).render(<App/>)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),language:"en",theme:"light",viewport:{width:720,height:180},
  })
  const capture=page.getByRole("button",{name:/screenshot|screen shot|capture/i})
  const toolbar=page.getByTestId("codevalanche-browser-toolbar")
  const address=page.getByLabel("Browser URL",{exact:true})
  const annotate=page.getByTestId("codevalanche-preview-annotate-toggle")
  const checks=[]
  for(const [index,width] of [720,320].entries()){
    await page.setViewportSize({width,height:180})
    await capture.waitFor()
    const measure=async(step:number)=>{
      await settled(page)
      if(shotsFolder)await page.screenshot({path:shotsFolder+"/next-right-capture-"+(3*index+step)+".png"})
      return {address:await address.boundingBox(),annotate:await annotate.boundingBox(),toolbar:await toolbar.boundingBox()}
    }
    const before=await measure(1)
    await capture.click()
    await toolbar.getByRole("status").waitFor()
    const waiting=await measure(2)
    assert.equal(await capture.count(),0)
    await page.evaluate(()=>Reflect.get(window,"done")())
    await capture.waitFor()
    const after=await measure(3)
    await annotate.press("Enter")
    checks.push({width,before,waiting,after})
  }
  t.diagnostic(JSON.stringify(checks))
  assert.deepEqual(errors,[])
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"actions")),["capture","annotate","capture","annotate"])
  for(const {before,waiting,after} of checks){
    assert.ok(before.address&&before.toolbar&&before.annotate)
    assert.deepEqual(after,before)
    assert.deepEqual(waiting,before)
  }
})
