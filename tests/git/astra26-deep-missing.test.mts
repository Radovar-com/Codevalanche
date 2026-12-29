import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("A missing choice in Commands leaves Enter inert until another search, arrow or pointer choice", async t => {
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
        const [removed,refresh]=React.useState(null)
        window.refreshTasks=refresh
        const conversations=["A","B","C"].filter(id=>id!==removed).map(id=>({
          id:"task:"+id,title:"Invoice review "+id,description:id==="C"?"Taxes":"Atlas",group:"Tasks",keywords:["task","chat","conversation"],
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
  const task=(id:string)=>page.getByTestId("codevalanche-studio-command-palette-action-task:"+id)
  const actions=()=>page.evaluate(()=>Reflect.get(window,"actions"))
  async function shot(n:number){
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/deep-missing-"+n+".png",animations:"disabled"})
  }
  async function selected(id:string){
    const option=await task(id).getAttribute("id")
    assert.equal(await active.getAttribute("id"),option)
    assert.equal(await search.getAttribute("aria-activedescendant"),option)
    assert.ok(await search.evaluate(el=>document.activeElement===el))
  }

  await launcher.press("Enter")
  await search.fill("invoice")
  await task("B").waitFor()
  await page.keyboard.press("ArrowDown")
  await selected("B")
  await shot(1)
  await page.evaluate(()=>Reflect.get(window,"refreshTasks")("B"))
  await task("B").waitFor({state:"detached"})
  await page.keyboard.press("Enter")
  await shot(2)
  assert.deepEqual(await actions(),[])
  assert.equal(await active.count(),0)
  assert.equal(await search.getAttribute("aria-activedescendant"),null)
  assert.ok(await search.evaluate(el=>document.activeElement===el))
  assert.equal(await page.getByText("Enter Run",{exact:true}).count(),0)
  assert.equal(await page.getByText("↑↓ Navigate",{exact:true}).count(),1)
  await page.keyboard.press("ArrowDown")
  await selected("A")
  await page.keyboard.type(" taxes")
  await selected("C")
  await shot(3)
  await page.keyboard.press("Control+a")
  await page.keyboard.type("invoice")
  await selected("A")
  // The implicit first result disappearing also cannot silently select C.
  await page.evaluate(()=>Reflect.get(window,"refreshTasks")("A"))
  await task("A").waitFor({state:"detached"})
  await page.keyboard.press("Enter")
  await shot(4)
  assert.deepEqual(await actions(),[])
  assert.equal(await active.count(),0)
  await page.keyboard.press("ArrowUp")
  await selected("C")
  await task("B").hover()
  await selected("B")
  await shot(5)
  await page.keyboard.press("Enter")
  await search.waitFor({state:"detached"})
  assert.deepEqual(await actions(),["B"])
  assert.deepEqual(errors,[])
})
