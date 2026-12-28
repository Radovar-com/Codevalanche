import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Hover cannot switch the announced command while another option has keyboard focus", async t => {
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
        const names=["January","February"]
        const common="Review wholesale orders for "
        const conversations=names.map(name=>({
          id:"task:"+name,title:common+name,description:"Atlas",group:"Tasks",keywords:["task","chat","conversation"],
          onSelect:()=>window.actions.push(name)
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
  const first=page.getByRole("option").first()
  const second=page.getByRole("option").nth(1)
  const shot=async(n:number)=>{
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/next-start-hover-"+n+".png",animations:"disabled"})
  }
  await launcher.press("Enter")
  await search.fill("wholesale")
  await second.waitFor()
  await page.keyboard.press("Tab")
  assert.ok(await first.evaluate(el=>document.activeElement===el))
  const intended=await first.getAttribute("id")
  assert.equal(await active.getAttribute("id"),intended)
  await shot(1)
  await second.hover()
  await shot(2)
  assert.ok(await first.evaluate(el=>document.activeElement===el))
  const indicated=await active.getAttribute("id")
  const announced=await search.getAttribute("aria-activedescendant")
  await page.keyboard.press("Enter")
  await page.waitForFunction(()=>document.activeElement?.textContent==="Commands")
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"actions")),["January"])
  await launcher.press("Enter")
  await search.fill("wholesale")
  await second.waitFor()
  await first.hover()
  await second.hover()
  await shot(3)
  assert.ok(await search.evaluate(el=>document.activeElement===el))
  assert.equal(await active.getAttribute("id"),await second.getAttribute("id"))
  await first.focus()
  await second.click()
  await page.waitForFunction(()=>document.activeElement?.textContent==="Commands")
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"actions")),["January","February"])
  assert.deepEqual(errors,[])
  assert.deepEqual({indicated,announced},{indicated:intended,announced:intended})
})
