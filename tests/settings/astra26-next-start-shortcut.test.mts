import assert from "node:assert/strict"
import test from "node:test"
import {build} from "esbuild"
import {chromium} from "@playwright/test"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("A refused Quick Ask chord stops masking the original conflict after Escape or Tab",async t=>{
  const bundle=await build({
    stdin:{loader:"tsx",resolveDir:import.meta.dirname,contents:`
      import {createRoot} from "react-dom/client"
      import {useState} from "react"
      import {TooltipProvider} from "@/components/ui/tooltip"
      import {CodevalancheDesktopQuickAskSettingsCard as QuickAsk} from "@/app/studio/settings/_components/CodevalancheDesktopQuickAskSettingsCard"
      function View(){
        const [settings,change]=useState({enabled:true,shortcut:"Ctrl+Shift+K"})
        return <div style={{maxWidth:540,padding:24}}><QuickAsk disabled={false}
          settings={settings} heldByOtherApp={settings.shortcut==="Ctrl+Shift+K"}
          onChange={next=>{window.saved.push(next.shortcut);change(next)}}/></div>
      }
      window.saved=[]
      createRoot(document.querySelector("main")).render(<TooltipProvider><View/></TooltipProvider>)
    `},bundle:true,charset:"utf8",write:false,platform:"browser",jsx:"automatic",
    define:{"process.env":'{"NODE_ENV":"production"}',"process.env.NODE_ENV":'"production"'},

  })
  const browser=await chromium.launch()
  t.after(()=>browser.close())
  const page=await browser.newPage({viewport:{width:960,height:680},locale:"en-US"})
  page.setDefaultTimeout(5000)
  const errors:string[]=[]
  page.on("pageerror",error=>errors.push(error.message))
  await page.route("**/*",route=>route.request().isNavigationRequest()
    ?route.fulfill({contentType:"text/html",body:'<!DOCTYPE html><html lang="en"><main style="height:100vh"></main></html>'})
    :route.fulfill({status:404,json:{ok:false}}))
  await page.goto("http://fixture.invalid/studio")
  await page.addStyleTag({content:await onboardingBrowserCss()})
  await page.addScriptTag({content:bundle.outputFiles[0]!.text})
  const shot=async(n:number)=>{
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/next-start-shortcut-"+n+".png",animations:"disabled"})
  }
  const change=page.getByRole("button",{name:"Change",exact:true})
  const reset=page.getByRole("button",{name:"Use default"})
  const chord=page.getByTestId("codevalanche-quick-ask-shortcut")
  const warning=page.getByRole("status")
  const refused=page.getByRole("alert")
  await change.waitFor()
  const original=await warning.innerText()
  assert.match(original,/Another app/)
  const observed:unknown[]=[]
  for(const [i,key] of ["Escape","Tab"].entries()){
    await change.click({trial:true})
    await change.click()
    await page.keyboard.press("a")
    assert.match(await refused.innerText(),/Hold two/)
    await shot(i*2+1)
    await page.keyboard.press(key)
    await shot(i*2+2)
    assert.equal(await chord.innerText(),"Ctrl+Shift+K")
    assert.equal(await change.getAttribute("aria-pressed"),"false")
    assert.ok(await (key==="Escape"?change:reset).evaluate(el=>document.activeElement===el))
    observed.push([await refused.count(),await warning.allInnerTexts()])
  }
  await change.click()
  await page.keyboard.press("Control+Shift+M")
  assert.equal(await chord.innerText(),"Ctrl+Shift+M")
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"saved")),["Ctrl+Shift+M"])
  assert.equal(await warning.count()+await refused.count(),0)
  await shot(5)
  assert.deepEqual(observed,[[0,[original]],[0,[original]]])
  assert.deepEqual(errors,[])
})
