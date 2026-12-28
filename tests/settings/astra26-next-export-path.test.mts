import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { buildCodevalancheChromiumBundle, createCodevalancheStudioTranslatorStub } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { CODEVALANCHE_LOCALE_BUNDLE_EN } from "../helpers/localizedTexts.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("A ChatGPT export result belongs to the submitted path, with both supported formats visible", async t=>{
  const browser=await chromium.launch({headless:true})
  t.after(()=>browser.close())
  const page=await browser.newPage({viewport:{width:960,height:680}})
  const requests:string[]=[]
  page.setDefaultTimeout(5000)
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec: { "next/navigation": "exports.useRouter=()=>({})" },
    stubsByModule: {
      "lib/localization/codevalancheLocalizationRuntime": createCodevalancheStudioTranslatorStub(CODEVALANCHE_LOCALE_BUNDLE_EN.messages, "en") + `
        exports.getCodevalancheLocalizationSnapshot = exports.getCodevalancheLocalizationServerSnapshot =
          () => ({ translator, presentation: {locale:"en", timeFormat:"24-hour", timeZone:"UTC"} })
        exports.useCodevalancheTextDirection = exports.readCodevalancheTextDirection = () => "ltr"`,
    },
    entry: `import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheDesktopImportSection} from "@/app/studio/settings/_components/CodevalancheDesktopImportSection"
      createRoot(document.querySelector("main")).render(<CodevalancheDesktopImportSection canManage />)`,
  })
  await page.route("**/*",route=>{
    const url=new URL(route.request().url())
    if(url.pathname==="/")return route.fulfill({contentType:"text/html",body:"<main></main>"})
    if(url.pathname.endsWith("/import/sources"))return route.fulfill({json:{ok:true,sources:[]}})
    if(url.pathname.endsWith("/import/status"))return route.fulfill({json:{ok:true,autosync:{enabled:false,updatedAt:null},sources:{},mappedConversationCount:0,releasedConversationCount:0,history:[]}})
    if(route.request().method()==="POST")requests.push(route.request().postDataJSON().filePath)
    return route.fulfill({status:400,json:{ok:false}})
  })
  await page.goto("http://import.test/")
  await page.addStyleTag({content:await onboardingBrowserCss()})
  await page.addScriptTag({content:script})
  const field=page.getByRole("textbox",{name:"ChatGPT export file path"})
  await field.waitFor()
  await field.evaluate(el=>el.scrollIntoView({block:"center"}))
  const submit=field.locator("..").getByRole("button")
  const area=field.locator("../..")
  const shot=async(n:number)=>{if(shotsFolder)await page.screenshot({path:shotsFolder+"/next-export-path-"+n+".png"})}
  const placeholder=await field.getAttribute("placeholder")
  await shot(1)
  await submit.press("Enter")
  await area.getByRole("alert").waitFor()
  assert.equal(requests.length,0)
  await field.fill("E:/Sample/First.zip")
  const first=await area.getByRole("alert").count()
  await shot(2)
  await submit.press("Enter")
  await area.getByText(/CV-IMPORT-005/).waitFor()
  await shot(3)
  await field.fill("E:/Sample/conversations.json")
  await shot(4)
  assert.deepEqual(requests,["E:/Sample/First.zip"])
  assert.deepEqual([first,await area.getByRole("alert").count()],[0,0])
  assert.match(placeholder??"",/conversations\.json.*\.zip/i)
})
