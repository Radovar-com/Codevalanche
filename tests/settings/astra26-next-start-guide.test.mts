import assert from "node:assert/strict"
import {createDefaultCodevalancheDesktopSettings} from "../../lib/desktop/codevalancheDesktopSettings.ts"
import test from "node:test"
import {build} from "esbuild"
import {chromium} from "@playwright/test"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Setup guide waits for the saved progress before offering to rerun or reset a dismissed walkthrough",async t=>{
  const bundle=await build({
    stdin:{loader:"tsx",resolveDir:import.meta.dirname,contents:`
      import {createRoot} from "react-dom/client"
      import {useState} from "react"
      import {TooltipProvider} from "@/components/ui/tooltip"
      import {CodevalancheDesktopSetupGuideSection as Guide} from "@/app/studio/settings/_components/CodevalancheDesktopSetupGuideSection"
      import {CODEVALANCHE_ONBOARDING_OPEN_EVENT} from "@/app/studio/_components/onboarding/CodevalancheOnboardingGate"
      window.walks=[]
      addEventListener(CODEVALANCHE_ONBOARDING_OPEN_EVENT,e=>window.walks.push(e.detail))
      function View(){return <div style={{padding:20}}><Guide/></div>}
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
  let release!:()=>void
  const gate=new Promise<void>(resolve=>{release=resolve})
  let reads=0
  const writes:string[]=[]
  await page.route("**/api/codevalanche-desktop/settings*",async route=>{
    if(route.request().method()!=="GET") {
      writes.push(route.request().method())
      return route.fulfill({status:405,json:{ok:false}})
    }
    reads++
    await gate
    const defaults=createDefaultCodevalancheDesktopSettings()
    const settings={...defaults,onboarding:{...defaults.onboarding,
      progress:{...defaults.onboarding!.progress,status:"dismissed"}}}
    await route.fulfill({json:{ok:true,settings,source:"file",loadState:"file",writable:true,revision:"r1",error:null}})
  })
  await page.goto("http://fixture.invalid/studio")
  await page.addStyleTag({content:await onboardingBrowserCss()})
  await page.addScriptTag({content:bundle.outputFiles[0]!.text})
  const shot=async(n:number)=>{
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/next-start-guide-"+n+".png",animations:"disabled"})
  }
  const rerun=page.getByTestId("codevalanche-setup-guide-rerun")
  const reset=page.getByTestId("codevalanche-setup-guide-reset")
  const check=page.getByTestId("codevalanche-setup-guide-recheck")
  await rerun.waitFor()
  await shot(1)
  const pending={rerun:await rerun.isDisabled(),reset:await reset.isDisabled(),checking:await check.isDisabled()}
  release()
  await page.getByRole("button",{name:"Resume",exact:true}).waitFor()
  assert.ok(reads>=1)
  assert.ok(await rerun.isEnabled()&&await reset.isEnabled())
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"walks")),[])
  await rerun.focus()
  await shot(2)
  await page.keyboard.press("Enter")
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"walks")),[{returnToSettings:true}])
  assert.deepEqual(writes,[])
  t.diagnostic(JSON.stringify({reads,pending}))
  assert.deepEqual(pending,{rerun:true,reset:true,checking:true})
  assert.deepEqual(errors,[])
})
