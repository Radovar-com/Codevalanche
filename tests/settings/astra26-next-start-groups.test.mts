import assert from "node:assert/strict"
import test from "node:test"
import {build} from "esbuild"
import {chromium} from "@playwright/test"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Settings group headings follow the caption scale and stay clear of keyboard targets",async t=>{
  const bundle=await build({
    stdin:{loader:"tsx",resolveDir:import.meta.dirname,contents:`
      import {createRoot} from "react-dom/client"
      import {useState} from "react"
      import {TooltipProvider} from "@/components/ui/tooltip"
      import {CodevalancheDesktopSettingsPanel as Panel} from "@/app/studio/settings/_components/CodevalancheDesktopSettingsPanel"
      function View(){
        const [section,change]=useState("general")
        return <Panel activeSection={section} projectId={null} boundProjectId={null}
          workspaceId={null} workspaceName={null} result={null} isLoading={false} isSaving={false}
          error={null} notice={null} onSectionChange={change} onClose={()=>{}} />
      }
      createRoot(document.querySelector("main")).render(<TooltipProvider><View/></TooltipProvider>)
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
    ?route.fulfill({contentType:"text/html",body:'<!DOCTYPE html><html lang="en"><main style="height:100vh"></main></html>'})
    :route.fulfill({status:404,json:{ok:false}}))
  await page.goto("http://fixture.invalid/studio")
  await page.addStyleTag({content:await onboardingBrowserCss()})
  await page.addScriptTag({content:bundle.outputFiles[0]!.text})
  const shot=async(n:number)=>{
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/next-start-groups-"+n+".png",animations:"disabled"})
  }
  const titles=page.getByTestId("settings-navigation-scroll").locator(".uppercase")
  const about=page.locator("#codevalanche-settings-tab-about")
  const search=page.getByRole("searchbox")
  await about.waitFor()
  const sizes:number[][]=[]
  const expected:number[][]=[]
  for(const [index,width,height,caption,body] of [[1,960,680,12,14],[2,1280,720,15,17.5]] as const){
    await page.setViewportSize({width,height})
    await page.evaluate(([caption,body])=>{
      document.documentElement.style.setProperty("--type-caption",caption+"px")
      document.documentElement.style.setProperty("--type-body",body+"px")
    },[caption,body] as const)
    await search.fill("missing-setting-99")
    await page.getByRole("button",{name:"Back",exact:true}).waitFor()
    await page.keyboard.press("Tab")
    await shot(index*2-1)
    const groups=await titles.evaluateAll(nodes=>nodes.map(el=>({
      font:parseFloat(getComputedStyle(el).fontSize),
      title:el.textContent,
      fits:el.scrollWidth<=el.clientWidth+1&&el.getBoundingClientRect().bottom<=el.nextElementSibling!.getBoundingClientRect().top+1,
    })))
    assert.ok(groups.length>=2&&groups.every(g=>g.title&&g.fits))
    sizes.push(groups.map(g=>g.font))
    expected.push(groups.map(()=>caption))
    await page.keyboard.press("Escape")
    assert.equal(await search.inputValue(),"")
    await about.focus()
    await shot(index*2)
    assert.ok(await about.evaluate(el=>document.activeElement===el))
  }
  t.diagnostic(JSON.stringify({sizes,expected}))
  assert.deepEqual(sizes,expected)
  assert.deepEqual(errors,[])
})
