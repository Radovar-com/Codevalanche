import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("P17: Quick Ask keeps the failing keystroke through a failed retry and refocuses on recovery", async t => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import Page from "@/app/studio/quick-ask/page"
      import {PanelErrorBoundary} from "@/components/ui/panel-error-boundary"
      window.reports=0
      createRoot(document.getElementById("root")).render(
        <PanelErrorBoundary name="route" message="outer" retryLabel="retry"><Page/></PanelErrorBoundary>
      )
      window.__ready=true
    `,
    stubsByModule: {
      "components/ui/icons": CODEVALANCHE_ICON_STUB,
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/codevalanche/errorReports/codevalancheErrorReports": "exports.recordCodevalancheError=()=>window.reports++",
      "components/ui/textarea": `
        const React=require("react")
        exports.Textarea=React.forwardRef((props,ref)=>{
          if (!window.fixed && props.value.includes("!")) throw Error("synthetic textarea")
          return React.createElement("textarea",{...props,ref})
        })`,
    },
  })
  const {page, errors}=await openCodevalancheChromiumBundle(t,script)
  page.setDefaultTimeout(5000)
  const field=page.getByRole("textbox")
  await field.fill("unsentZ")
  await field.press("End")
  await field.press("ArrowLeft")
  await page.keyboard.type("!")
  const notice=page.locator("[data-panel-error]")
  await notice.waitFor()
  assert.equal(await notice.getAttribute("data-panel-error"),"quick-ask")
  await notice.getByRole("button").click()
  await page.waitForFunction(()=>(window as any).reports===2)
  await page.evaluate(()=>{(window as any).fixed=true})
  await notice.getByRole("button").click()
  await field.waitFor()
  assert.equal(await field.inputValue(),"unsent!Z")
  assert.equal(await field.evaluate(el=>el===document.activeElement),true)
  await page.keyboard.type(" more")
  assert.equal(await field.inputValue(),"unsent! moreZ")
  assert.equal(await page.evaluate(()=>(window as any).reports),2)
  assert.equal(new URL(page.url()).pathname,"/")
  // The host hides this always-on-top window on the close route, even when
  // a broken field cannot receive keystrokes or mount on retry.
  await page.route(url=>url.pathname==="/studio/quick-ask/close",route=>
    route.fulfill({contentType:"text/html",body:"<main>hidden</main>"}))
  await page.evaluate(()=>{(window as any).fixed=false})
  await page.keyboard.type("!")
  await notice.waitFor()
  await notice.getByRole("button").focus()
  await page.keyboard.press("Escape")
  await page.waitForURL(url=>url.pathname==="/studio/quick-ask/close",{timeout:5000})
  assert.deepEqual(errors.filter(e=>!e.includes("synthetic textarea")),[])
})
