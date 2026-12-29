import assert from "node:assert/strict"
import test from "node:test"
import {build} from "esbuild"
import {chromium} from "@playwright/test"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Settings search has a keyboard destination after Back, a match and Escape without reclaiming outside clicks",async t=>{
  const bundle=await build({
    stdin:{loader:"tsx",resolveDir:import.meta.dirname,contents:`
      import {createRoot} from "react-dom/client"
      import {useState} from "react"
      import {TooltipProvider} from "@/components/ui/tooltip"
      import {CodevalancheDesktopSettingsPanel as Panel} from "@/app/studio/settings/_components/CodevalancheDesktopSettingsPanel"
      function View(){
        const [section,change]=useState("general")
        return <TooltipProvider><Panel activeSection={section} projectId={null} boundProjectId={null}
          workspaceId={null} workspaceName={null} result={null} isLoading={false} isSaving={false}
          error={null} notice={null} onSectionChange={change} onClose={()=>{}} /></TooltipProvider>
      }
      createRoot(document.querySelector("main")).render(<View/>)
    `},bundle:true, loader: { ".css": "empty", ".module.css": "empty" },charset:"utf8",write:false,platform:"browser",jsx:"automatic",
    define:{"process.env":'{"NODE_ENV":"production"}',"process.env.NODE_ENV":'"production"'},
  })
  const browser=await chromium.launch()
  t.after(()=>browser.close())
  const page=await browser.newPage({viewport:{width:960,height:680},locale:"en-US"})
  page.setDefaultTimeout(5000)
  const errors:string[]=[]
  page.on("pageerror",error=>errors.push(error.message))
  await page.route("**/*",route=>route.request().isNavigationRequest()
    ?route.fulfill({contentType:"text/html",body:'<html lang="en"><main style="height:100vh"></main></html>'})
    :route.fulfill({status:404,json:{ok:false}}))
  await page.goto("http://fixture.invalid/studio")
  await page.addStyleTag({content:await onboardingBrowserCss()})
  await page.addScriptTag({content:bundle.outputFiles[0]!.text})
  const search=page.getByRole("searchbox",{name:"Search settings"})
  const shot=async(n:number)=>{
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/deep-settings-"+n+".png",animations:"disabled"})
  }
  const who=()=>page.evaluate(()=>document.activeElement?.id||document.activeElement?.getAttribute("aria-label")||document.activeElement?.tagName)
  const back=page.getByRole("button",{name:"Back",exact:true})
  const matches=page.locator("nav .cv-menu-surface button")
  await search.fill("will-not-match-281")
  await back.waitFor()
  await page.keyboard.press("Tab")
  assert.equal(await back.evaluate(b=>document.activeElement===b),true)
  await shot(1)
  await page.keyboard.press("Enter")
  await back.waitFor({state:"detached"})
  await shot(2)
  const returned=await who()
  await page.keyboard.type("shortcuts")
  const typed=await search.inputValue()
  if(!typed) await search.fill("shortcuts")
  const first=matches.first()
  await first.waitFor()
  assert.match(await first.innerText(),/Shortcuts/i)
  await page.keyboard.press("Tab")
  assert.equal(await first.evaluate(el=>document.activeElement===el),true)
  await shot(3)
  await page.keyboard.press("Enter")
  const active=page.locator("#codevalanche-settings-tab-shortcuts[aria-current=page]")
  await active.waitFor()
  await shot(4)
  const entered=await who()
  await search.fill("shortcuts")
  await first.waitFor()
  await page.keyboard.press("Tab")
  await page.keyboard.press("Escape")
  await first.waitFor({state:"detached"})
  await shot(5)
  const escaped=await who()
  await search.fill("shortcut")
  await first.waitFor()
  const about=page.locator("#codevalanche-settings-tab-about")
  await about.click({ timeout: 3500 })
  await first.waitFor({state:"detached"})
  assert.equal(await about.getAttribute("aria-current"),"page")
  assert.equal(await about.evaluate(el=>document.activeElement===el),true)
  assert.deepEqual(errors,[])
  t.diagnostic(JSON.stringify({returned,typed,entered,escaped}))
  assert.deepEqual({returned,typed,entered,escaped},{returned:"Search settings",typed:"shortcuts",
    entered:"codevalanche-settings-tab-shortcuts",escaped:"Search settings"})
})
