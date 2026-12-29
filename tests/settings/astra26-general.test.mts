import assert from "node:assert/strict"
import test from "node:test"
import {build} from "esbuild"
import {chromium} from "@playwright/test"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("General preserves its accessible heading without repeating the selected tab above Account",async t=>{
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
  const heading=page.getByRole("heading",{level:2,name:"General",exact:true})
  const tab=page.getByTestId("settings-subtab-general")
  const account=page.getByTestId("settings-account-row")
  const shot=async(n:number)=>{
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/general-"+n+".png",animations:"disabled"})
  }
  await account.waitFor()
  assert.equal(await heading.count(),1)
  await tab.focus()
  await shot(1)
  await page.getByTestId("settings-subtab-system-activity").press("Enter")
  await account.waitFor({state:"detached"})
  await shot(2)
  await tab.press("Enter")
  await account.waitFor()
  assert.equal(await tab.getAttribute("aria-selected"),"true")
  assert.equal(await heading.count(),1)
  assert.ok(await account.isVisible())
  await shot(3)
  assert.deepEqual(errors,[])
  const h=await heading.boundingBox()
  assert.ok(h && h.height<=1 && h.width<=1,"General is already visible in both the current tab and navigation")
})
