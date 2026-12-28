import assert from "node:assert/strict"
import test from "node:test"
import {build} from "esbuild"
import {chromium} from "@playwright/test"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("An empty settings result leaves section names visible and allows a direct click",async t=>{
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
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/deep-no-match-"+n+".png",animations:"disabled"})
  }
  const back=page.getByRole("button",{name:"Back",exact:true})
  const firstSection = page.locator("nav [id^=codevalanche-settings-tab-]").first()
  const about = page.locator("#codevalanche-settings-tab-about")
  const visible:boolean[]=[]
  for(const [index,width,height] of [[1,960,680],[2,1280,720]] as const){
    await page.setViewportSize({width,height})
    await search.fill("missing-setting-99")
    await back.waitFor()
    await page.keyboard.press("Tab")
    assert.ok(await back.evaluate(b=>document.activeElement===b))
    await shot(index*3-2)
    visible.push(await firstSection.evaluate(el=>{
      const r=el.getBoundingClientRect()
      const box=el.closest("nav")!.querySelector(".cv-menu-surface")!
      return r.top >= box.getBoundingClientRect().bottom && el.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))
    }))
    await back.press("Enter")
    assert.ok(await search.evaluate(el=>document.activeElement===el))
    await shot(index*3-1)
    await search.fill("missing-setting-99")
    await back.waitFor()
    await about.click()
    await shot(index*3)
    assert.equal(await about.getAttribute("aria-current"),"page")
    assert.equal(await search.inputValue(),"")
    await firstSection.click()
    await search.fill("missing-setting-99")
    await back.waitFor()
    await page.keyboard.press("Tab")
    await page.keyboard.press("Escape")
    await back.waitFor({state:"detached"})
    assert.ok(await search.evaluate(el=>document.activeElement===el))
  }
  assert.deepEqual(errors,[])
  assert.deepEqual(visible,[true,true])
})
