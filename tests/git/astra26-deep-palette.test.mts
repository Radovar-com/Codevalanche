import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Enter follows the conversation picked in Commands when another result arrives or leaves above it", async t => {
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{
      "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/localization/codevalancheLocalizationRuntime":"exports.useCodevalancheTextDirection=()=>'ltr'",
      "lib/ui/codevalancheKeymapRuntime":"exports.useCodevalancheKeymap=()=>({})",
      "lib/ui/codevalancheAppearanceRuntime":"exports.useCodevalancheAppearance=()=>{throw Error('preview only')}",
      "app/studio/_components/useCodevalancheDesktopMenuKeyboard":"exports.readCodevalancheDesktopMenuKeyRouting=()=>'none'",
    },
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {DEFAULT_CODEVALANCHE_THEME_STATE} from "@/lib/ui/theme-state"
      import {CodevalancheStudioCommandPalette} from "@/app/studio/_components/CodevalancheStudioCommandPalette"
      import {useCodevalancheStudioDialogOpenState} from "@/app/studio/_components/useCodevalancheStudioPanelFocusReturn"
      window.actions=[]
      window.fetch=async()=>{throw Error("unexpected request")}
      const preview={state:DEFAULT_CODEVALANCHE_THEME_STATE,variant:"light",updateState:()=>window.actions.push("appearance")}
      function Host(){
        const [open,setOpen,returnFocusRef]=useCodevalancheStudioDialogOpenState()
        const [newest,refresh]=React.useState(false)
        window.refreshTasks=refresh
        const conversations=(newest?["D","A","B","C"]:["A","B","C"]).map(id=>({
          id:"task:"+id,title:"Invoice review "+id,description:"Atlas",group:"Tasks",keywords:["task","chat","conversation"],
          onSelect:()=>window.actions.push(id)
        }))
        return <>
          <button onClick={()=>setOpen(true)}>Commands</button>
          <CodevalancheStudioCommandPalette open={open} onOpenChange={setOpen} returnFocusRef={returnFocusRef}
            onSelectAction={id=>window.actions.push(id)} previewAppearance={preview} extraItems={conversations}/>
        </>
      }
      createRoot(document.getElementById("root")).render(<Host/>)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),language:"en",theme:"light",viewport:{width:960,height:680},
  })
  const launcher=page.getByRole("button",{name:"Commands",exact:true})
  const search=page.getByRole("combobox")
  const active=page.getByRole("option",{selected:true})
  const target=page.getByTestId("codevalanche-studio-command-palette-action-task:B")
  const arrival=page.getByTestId("codevalanche-studio-command-palette-action-task:D")
  const observed=[]
  async function shot(n:number) {
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/deep-palette-"+n+".png",animations:"disabled"})
  }
  for(const [index,insert] of [true,false].entries()){
    await launcher.press("Enter")
    await search.fill("invoice")
    await target.waitFor()
    for(let n=0;n<(insert?1:2);n++)await page.keyboard.press("ArrowDown")
    const id=await target.getAttribute("id")
    assert.equal(await active.getAttribute("id"),id)
    await shot(index*2+1)
    await page.evaluate(value=>Reflect.get(window,"refreshTasks")(value),insert)
    await arrival.waitFor({state:insert?"visible":"detached"})
    await shot(index*2+2)
    assert.ok(await search.evaluate(el=>document.activeElement===el))
    observed.push({selected:(await active.getAttribute("id"))===id, announced:(await search.getAttribute("aria-activedescendant"))===id})
    await page.keyboard.press("Enter")
    await search.waitFor({state:"detached"})
    await page.waitForFunction(()=>document.activeElement?.textContent==="Commands")
  }
  const actions=await page.evaluate(()=>Reflect.get(window,"actions"))
  t.diagnostic(JSON.stringify({observed,actions}))
  assert.deepEqual(errors,[])
  assert.deepEqual(actions,["B","B"])
  assert.deepEqual(observed,[{selected:true,announced:true},{selected:true,announced:true}])
})
