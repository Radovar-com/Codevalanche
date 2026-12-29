import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {settled} from "../_helpers/codevalancheSettledPage.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Browser history keeps directions apart when Back is clicked again at the first page",async t=>{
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
        const [index,move]=React.useState(2)
        const [last,setLast]=React.useState(2)
        window.twoPages=()=>{move(0);setLast(1)}
        const url="https://example.invalid/"+index
        return <><CodevalancheStudioBrowserToolbar activeBrowserUrl={url} committedBrowserUrl={url}
          displayedBrowserAddress={url} canReload canGoBack={index>0} canGoForward={index<last}
          isActiveBrowserUrlLocal={false} suggestions={[]} showSuggestions={false}
          isCapturingScreenshot={false} inspectorMode={null} annotationBlockedReason={null}
          problemsBadge={{total:0,count:0,severity:null}} isProblemsPanelOpen={false}
          onBack={()=>{window.actions.push("back");move(index-1)}}
          onForward={()=>{window.actions.push("forward");move(index+1)}}
          onReload={()=>window.actions.push("reload")}
          onAddressChange={()=>{}} onAddressFocusChange={()=>{}} onNavigateAddress={()=>{}}
          onChooseSuggestion={()=>{}} onToggleProblems={()=>{}} onTakeScreenshot={()=>{}}
          onToggleAnnotate={()=>window.actions.push("annotate")} onCopyLink={()=>{}}
          onOpenExternally={()=>window.actions.push("external")} onNewTab={()=>{}}/>
          <p className="p-3 text-platform-label text-[var(--cv-fg)]">{'Page '+(index+1)+' of '+(last+1)}</p></>
      }
      createRoot(document.getElementById("root")).render(<App/>)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),language:"en",theme:"light",viewport:{width:720,height:180},
  })
  const button=(name:string)=>page.getByRole("button",{name,exact:true})
  const address=page.getByLabel("Browser URL",{exact:true})
  const checks=[]
  for(const [i,width] of [720,320].entries()){
    await page.setViewportSize({width,height:180})
    if(i===1)await page.evaluate(()=>Reflect.get(window,"twoPages")())
    const direction=i===0?"Back":"Forward"
    await button(direction).waitFor()
    const positions:(number|undefined)[][]=[]
    async function record(step:number){
      await settled(page)
      if(shotsFolder)await page.screenshot({path:shotsFolder+"/deep-browser-nav-"+(i*4+step-i)+".png",animations:"disabled"})
      const reload=await button("Refresh browser").boundingBox()
      const field=await address.boundingBox()
      positions.push([reload?.x,reload?.y,field?.x,field?.y,field?.width])
    }
    if(i===0){
      await record(1)
      await button(direction).click()
      await page.getByText("Page 2 of 3").waitFor()
    }
    await record(2)
    const base=await button(direction).boundingBox()
    assert.ok(base)
    const click=()=>page.mouse.click(base.x+base.width/2,base.y+base.height/2)
    await click()
    await button(direction).waitFor({state:"detached"})
    await record(3)
    await click()
    await record(4)
    checks.push({width,positions,actions:await page.evaluate(()=>Reflect.get(window,"actions").splice(0)),value:await address.inputValue()})
  }
  t.diagnostic(JSON.stringify(checks))
  assert.deepEqual(errors,[])
  for(const c of checks){
    assert.deepEqual(c.actions,c.width===720?["back","back"]:["forward"])
    assert.equal(c.value,"https://example.invalid/"+(c.width===720?0:1))
    for(const pos of c.positions)assert.deepEqual(pos,c.positions[0])
  }
})
