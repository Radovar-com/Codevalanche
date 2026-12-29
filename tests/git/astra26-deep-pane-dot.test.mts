import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Clicking the unread or unsaved dot selects its tab and never closes it", async t => {
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{"lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB},
    entry:`
      import {createRoot} from "react-dom/client"
      import {useState} from "react"
      import {CodevalancheStudioPaneTabs,CodevalancheStudioPaneHeader,CodevalancheStudioPaneControls} from "@/app/studio/_components/CodevalancheStudioPaneChrome"
      function Example({kind}) {
        const [active,setActive]=useState("a")
        const chat=kind==="chat"
        return <CodevalancheStudioPaneHeader controls={<CodevalancheStudioPaneControls kind={kind} name={kind} onClose={()=>{}} onToggleMaximized={()=>{}} maximized={false}/>}>
          <CodevalancheStudioPaneTabs testId={kind} activeId={active} onSelect={setActive} onClose={()=>document.title="closed"}
            tabs={[{id:"a",label:chat?"Chat 1":"main.ts"},{id:"b",label:chat?"Chat 2":"app.ts",marked:true,markLabel:chat?"New reply":"Unsaved",markTone:chat?"attention":undefined}]}
            ariaLabel={kind} />
        </CodevalancheStudioPaneHeader>
      }
      createRoot(document.getElementById("root")).render(<><Example kind="chat"/><Example kind="files"/></>)
      window.__ready = true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),viewport:{width:426,height:142},language:"en",theme:"dark",
  })
  const shot=async(n:number)=>{
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/deep-pane-dot-"+n+".png",animations:"disabled"})
  }
  const states=[]
  for(const [i,name] of ["chat","files"].entries()){
    const tabs=page.getByTestId(name)
    const tab=tabs.getByRole("tab").last()
    const dot=tabs.locator('span[aria-hidden="true"].rounded-full').last()
    await tabs.getByRole("tab").first().focus()
    await page.keyboard.press("ArrowRight")
    assert.equal(await tab.getAttribute("aria-selected"),"true")
    await shot(i*2+1)
    await page.keyboard.press("ArrowLeft")
    await dot.click()
    await shot(i*2+2)
    states.push([await tab.getAttribute("aria-selected"),await tab.evaluate(el=>el===document.activeElement)])
    assert.match(await tab.getAttribute("aria-label")||"",i===0?/New reply/:/Unsaved/)
    assert.notEqual(await page.title(),"closed")
  }
  assert.deepEqual(states,[["true",true],["true",true]])
  assert.deepEqual(errors,[])
})
