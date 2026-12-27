import { localizedTexts, textKeys, textsByLanguage } from "../helpers/localizedTexts.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"
import { buildAnnotationMeasurementScript, readAnnotationMeasurements } from "../../lib/codevalanche/workspace/pageAnnotationRecheck.ts"
const PAGE_ANNOTATION_RECHECK_KEYS = textKeys("studio.previewAnnotation.recheck", "studio.browser.sessionNumber", "studio.browser.sharedHistory")
const PAGE_ANNOTATION_RECHECK_MESSAGES = textsByLanguage("studio.previewAnnotation.recheck.", "studio.browser.sessionNumber", "studio.browser.sharedHistory")
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("local annotations compare only the same tab, launch and viewport after a real reload", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "components/ui/icons": CODEVALANCHE_ICON_STUB,
      "app/studio/_components/useCodevalancheDesktopBrowserSettings": 'exports.useCodevalancheDesktopBrowserSettings=()=>({annotationScreenshots:"never"})',
      "app/studio/_components/codevalancheStudioWorkspaceRequest": 'exports.requestCodevalancheWorkspace=()=>{throw Error("unexpected request")}',
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {InspectorContainer} from "@/app/studio/_components/containers/InspectorContainer"
      import {StudioAnnotationChipsContext,useStudioAnnotationChips} from "@/app/studio/_components/containers/useStudioAnnotationChips"
      import {buildCodevalancheNativeAnnotationSessionKey} from "@/lib/codevalanche/workspace/workspacePreviewInspectorProtocol"
      import {PageAnnotationRecheck} from "@/app/studio/_components/PageAnnotationRecheck"
      const box = document.body.appendChild(document.createElement('iframe'))
      box.width="800"; box.height="500"; box.style.border="none"
      const callbacks = new Set()
      window.framesSent=[]
      const url=location.origin+"/cart"
      const host={
        tabId:'one',url,
        evalScript: async (id,source)=>{ box.contentWindow.eval(source); return {ok:true} },
        onUserBrowserEvent:fn=>{callbacks.add(fn);return ()=>callbacks.delete(fn)}
      }
      const root=createRoot(document.getElementById("root"))
      function App({epoch,scope,tabId,active,conversation}) {
        const store=useStudioAnnotationChips({conversationKey:conversation})
        window.store=store
        const page={...host,tabId,recheckScope:scope}
        const key=buildCodevalancheNativeAnnotationSessionKey(page)
        return <StudioAnnotationChipsContext.Provider value={store.sink}>
          {active && <InspectorContainer state={{mode:"annotate"}} dispatch={()=>{}} previewIframeRef={{current:null}}
            nativeTransport={page} session={null} annotationPreviewKey={key} annotationWorkspaceId="project"
            refreshKey={epoch} previewInspectorEnabled/>}
          <PageAnnotationRecheck page={page} epoch={epoch}/>
        </StudioAnnotationChipsContext.Provider>
      }
      window.show=(epoch,scope="session",tabId="one",active=false,conversation="chat")=>
        root.render(<App {...{epoch,scope,tabId,active,conversation}}/>)
      window.deliver=(payload,tabId="one")=>callbacks.forEach(fn=>fn({type:"inspector",tabId,payload,pressed:payload.type==="element_selected"}))
      window.navigating=()=>callbacks.forEach(fn=>fn({type:"loadStarted",tabId:"one",url}))
      box.onload=()=>{
        box.contentWindow.__codevalancheInspector={post(payload){
          window.framesSent.push(payload)
          if(!window.hold) window.deliver(payload)
        }}
        window.loaded=(window.loaded||0)+1
        window.show(window.loaded,"session","one",window.loaded===1)
      }
      window.start=()=>{box.src=url}
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    origin:"http://127.0.0.1:4291", initialCss:await motionRegressionCss(),
  })
  page.setDefaultTimeout(5000)
  let loads = 0
  await page.route("**/cart", route => {
    const fixed = ++loads > 1
    return route.fulfill({ contentType:"text/html", body:`<!doctype html><meta charset="utf-8">
      <style>body{margin:48px;font:18px system-ui}button{display:block;margin:20px 0;background:#115f58;border:none;color:white;
      border-radius:8px;white-space:nowrap;overflow:hidden;font:16px system-ui;width:160px;height:40px}
      #buy{width:${fixed?192:80}px;height:${fixed?48:32}px}
      [data-testid=save]{font-size:${fixed?18:12}px}</style>
      <h2>Shopping cart</h2><button id="buy">Complete purchase</button>
      <button data-testid="save">Save for later</button><button id="back">Back</button>
      <button>Details</button><input value="PRIVATE">
      <script>window.clicks=0;document.onclick=()=>window.clicks++</script>` })
  })
  await page.evaluate("window.start()")
  await page.waitForFunction("window.framesSent.some(x=>x.type==='ready')")
  const frame = page.frameLocator("iframe")
  const capture = async (name:string) => {
    if (process.env.PAGE_RECHECK_PROOF) await page.locator("iframe").screenshot({path:process.env.PAGE_RECHECK_PROOF+"/"+name+".png"})
  }
  await capture("before")
  for (const [index, button] of (await frame.locator("button").all()).entries()) {
    await button.click()
    await page.waitForFunction("window.store.chips.length==="+(index+1))
    await page.keyboard.press("Escape")
  }
  await page.evaluate(`window.store.clear("chat",window.store.chips.map(c=>c.id),"turn");
    window.store.settleSent("chat","turn",true);window.show(1)`)
  await page.waitForFunction("window.store.sink.sent.length===4")
  const check = page.getByTestId("page-annotation-recheck")
  assert.equal(await check.count(),0)
  await page.evaluate("document.querySelector('iframe').contentWindow.location.reload()")
  await page.waitForFunction("window.loaded===2")
  await capture("after")
  await frame.locator("#back").evaluate(el=>el.after(el.cloneNode(true)))
  await check.waitFor()
  await check.click()
  const results = page.getByTestId("page-annotation-results")
  await results.waitFor()
  const summary=page.getByRole("dialog").getByRole("status")
  assert.match(await summary.innerText(),/Compared: 2\/4/)
  const text = await results.innerText()
  assert.match(text,/80 × 32/)
  assert.match(text,/192 × 48/)
  assert.match(text,/12 px/)
  assert.match(text,/18 px/)
  assert.equal((text.match(/unique/gi)??[]).length,2)
  assert.equal(await results.locator("table").count(),2)
  if (process.env.PAGE_RECHECK_PROOF) await page.getByRole("dialog").screenshot({path:process.env.PAGE_RECHECK_PROOF+"/report.png"})
  await page.keyboard.press("Escape")
  await results.waitFor({state:"detached"})
  await frame.locator("#buy").evaluate(el=>el.setAttribute("hidden",""))
  await frame.locator("[data-testid=save]").evaluate(el=>{
    const changed=document.createElement("a")
    changed.setAttribute("data-testid","save")
    changed.textContent=el.textContent
    el.replaceWith(changed)
  })
  await check.click()
  await results.waitFor()
  assert.equal(await results.locator("table").count(),0)
  await page.keyboard.press("Escape")
  await results.waitFor({state:"detached"})
  for (const change of ['2,"other"', '2,"session","two"', '2,"session","one",false,"other"']) {
    await page.evaluate("window.show("+change+")")
    await check.waitFor({state:"detached"})
    await page.evaluate("window.show(2)")
    await check.waitFor()
  }
  await page.locator("iframe").evaluate(el=>el.setAttribute("width","760"))
  await check.click()
  await results.waitFor()
  assert.match(await summary.innerText(),/Compared: 0\/4/)
  assert.match(await results.innerText(),/Restore the original viewport/)
  assert.equal(await results.locator("table").count(),0)
  await page.keyboard.press("Escape")
  await results.waitFor({state:"detached"})
  await page.evaluate("window.hold=true")
  await check.click()
  await page.evaluate(`const pending=window.framesSent.at(-1)
    window.deliver(pending,"other")
    window.deliver({...pending,ticket:"wrong"})
    window.deliver({...pending,sizes:[]})`)
  await page.getByRole("dialog").waitFor()
  assert.equal(await results.count(),0)
  await page.evaluate("window.navigating()")
  await page.getByRole("dialog").waitFor({state:"detached"})
  await check.click()
  await page.getByRole("dialog").waitFor()
  await page.evaluate("window.show(3)")
  await page.getByRole("dialog").waitFor({state:"detached"})
  await page.evaluate("window.deliver(window.framesSent.at(-1))")
  assert.equal(await results.count(),0)
  assert.equal(await page.evaluate("document.querySelector('iframe').contentWindow.clicks"),0)
  assert.doesNotMatch(await page.evaluate("JSON.stringify(window.framesSent.filter(x=>x.type==='annotation_measurements'))"),/PRIVATE|purchase|data:image/)
  assert.deepEqual(errors,[])
})

test("no outside, changed route, invalid or oversized measurement request or reply", () => {
  const target = {pageRoute:"/cart", selector:"#go", tagName:"button", id:"go"} as Parameters<typeof buildAnnotationMeasurementScript>[1][number]
  for (const url of ["https://example.org/cart","http://localhost/cart#other","http://localhost/cart?other","http://user@localhost/cart"]) {
    assert.equal(buildAnnotationMeasurementScript(url,[target],"x"),null)
  }
  assert.equal(buildAnnotationMeasurementScript("http://localhost/cart",Array(9).fill(target),"x"),null)
  const frame = {__codevalanchev2PreviewInspector:true,type:"annotation_measurements",ticket:"x",viewport:[800,500,1],sizes:[[12,16,14]]}
  assert.ok(readAnnotationMeasurements(frame,"x",1))
  for (const patch of [{viewport:[800,500,NaN]},{sizes:[[1,-2,3]]},{sizes:[[1,2,"secret"]]},{value:"private"},{sizes:[]}]){
    assert.equal(readAnnotationMeasurements({...frame,...patch},"x",1),null)
  }
})

test("all Studio bundles expose the recheck messages", async () => {
  assert.ok(Object.keys(PAGE_ANNOTATION_RECHECK_MESSAGES).length>=18)
  for (const [locale,messages] of Object.entries(PAGE_ANNOTATION_RECHECK_MESSAGES)) {
    const bundle = { messages: localizedTexts(`${locale}Studio`) }
    for (const key of PAGE_ANNOTATION_RECHECK_KEYS) {
      assert.ok(messages[key].trim())
      assert.equal(Object.values(bundle).some(value => (value as Record<string,string>)[key] === messages[key]),true)
    }
  }
})
