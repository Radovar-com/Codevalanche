import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Commands distinguishes long task names by their last word before Enter", async t => {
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
        const common="Reconcile the remaining purchase orders for the international wholesale warehouse and shipment records from "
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
  const visible:boolean[]=[]
  for(const [index,width,height] of [[1,960,680],[2,1280,720]] as const) {
    await page.setViewportSize({width,height})
    await launcher.press("Enter")
    await search.fill("wholesale")
    const options=page.getByRole("option")
    await options.nth(1).waitFor()
    assert.equal(await options.count(),2)
    for(const [i,name] of ["January","February"].entries()) {
      if(i) await page.keyboard.press("ArrowDown")
      const choice=options.nth(i)
      assert.equal(await active.getAttribute("id"),await choice.getAttribute("id"))
      assert.equal(await search.getAttribute("aria-activedescendant"),await choice.getAttribute("id"))
      assert.ok(await search.evaluate(el=>document.activeElement===el))
      if(shotsFolder)await page.screenshot({
        path:shotsFolder+"/next-start-palette-"+(index*2-1+i)+".png",animations:"disabled",
      })
      const title=choice.getByText(new RegExp(name+"$"))
      assert.ok((await title.innerText()).length<=120)
      visible.push(await title.evaluate(el=>{
        const text=el.firstChild!
        const end=document.createRange()
        end.setStart(text,text.textContent!.length-1)
        end.setEnd(text,text.textContent!.length)
        const last=end.getBoundingClientRect()
        const frame=el.getBoundingClientRect()
        const list=el.closest('[role="listbox"]')!.getBoundingClientRect()
        return last.right<=frame.right+1 && last.left>=frame.left-1 && last.bottom<=frame.bottom+1
          && last.top>=list.top && last.bottom<=list.bottom && last.width>0
      }))
    }
    await page.keyboard.press(index===1?"Escape":"Enter")
    await search.waitFor({state:"detached"})
    await page.waitForFunction(()=>document.activeElement?.textContent==="Commands")
  }
  assert.deepEqual(errors,[])
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"actions")),["February"])
  assert.deepEqual(visible,[true,true,true,true])
})
