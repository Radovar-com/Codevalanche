import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { buildCodevalanchePreviewInspectorOverlayScript } from "../../lib/codevalanche/workspace/workspacePreviewInspector.ts"
import { buildCodevalancheNativeAnnotationSessionKey } from "../../lib/codevalanche/workspace/workspacePreviewInspectorProtocol.ts"
import { buildCodevalanchePreviewAnnotationChipMarkers as markers } from "../../lib/codevalanche/workspace/workspacePreviewAnnotationChips.ts"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ICON_STUB, CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB
} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"

const url = "http://127.0.0.1:4295/check"
const key = (tabId: string) => buildCodevalancheNativeAnnotationSessionKey({ tabId, url })!

test("same-page pins stay inside their browser session, including another tab of that session", () => {
  const pins = ["main", "cv2-other"].map(id => ({
    id, previewKey: key(id), evidence: {
      selector: "#export", pageRoute: "/check", ariaLabel: null, className: null, id: "export",
      tagName: "button", role: null, text: "Export", rect: { width: 70, height: 36, top: 10, left: 30 },
      viewport: { devicePixelRatio: 1, height: 180, width: 420, scrollX: 0, scrollY: 0 },
    },
  }))
  assert.deepEqual(markers(pins, key("new")).map(m => m.number), [1])
  assert.deepEqual(markers(pins, key("cv2-new")).map(m => m.number), [2])
  assert.deepEqual(markers(pins, key("cv2-new") + "?other"), [])
  assert.deepEqual(markers(pins, "workspace|launch|" + url), [])
  assert.deepEqual(markers(pins, null), [])
})

test("two isolated local contexts can annotate the same control and switch without moving a note", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB,
      "components/ui/icons": CODEVALANCHE_ICON_STUB,
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioBrowserTabStrip, CodevalancheStudioBrowserDataPanel} from "@/app/studio/_components/CodevalancheStudioBrowserTabChrome"
      import {CodevalancheStudioComposerAnnotationChips} from "@/app/studio/_components/CodevalancheStudioComposerAnnotationChips"
      import {useStudioAnnotationChips} from "@/app/studio/_components/containers/useStudioAnnotationChips"
      import {openCodevalancheUserBrowserTab, selectCodevalancheUserBrowserTab, secondSignInTabId} from "@/app/studio/_components/codevalancheStudioUserBrowserTabsModel"
      import {buildCodevalanchePreviewAnnotationChip as chip, buildCodevalanchePreviewAnnotationChipMarkers as markers} from "@/lib/codevalanche/workspace/workspacePreviewAnnotationChips"
      import {buildCodevalancheNativeAnnotationSessionKey as key} from "@/lib/codevalanche/workspace/workspacePreviewInspectorProtocol"
      const url=${JSON.stringify(url)}
      const first=openCodevalancheUserBrowserTab({tabs:[],activeTabId:null,version:0},{url})
      const both=openCodevalancheUserBrowserTab(first,{url,activate:false},secondSignInTabId)
      function App(){
        const [state,set]=React.useState(both)
        const {chips,sink,remove}=useStudioAnnotationChips({conversationKey:"lab"})
        const active=key({tabId:state.activeTabId,url})
        window.active=active
        window.markers=markers(chips,active)
        window.add=(evidence,id)=>sink.add({...chip({id,evidence,previewKey:active,pageUrl:url,createdAt:"2026-01-01"}),image:null})
        window.note=(evidence,text)=>sink.noteByPicks(evidence.previewKey,[evidence.pickId],text)
        window.__ready=true
        return <>
          <CodevalancheStudioBrowserTabStrip tabs={state.tabs} activeTabId={state.activeTabId}
            onSelectTab={id=>set(s=>selectCodevalancheUserBrowserTab(s,id))} onSecondSignIn={()=>{}}/>
          <CodevalancheStudioBrowserDataPanel mode="history" sharedHistory history={[{title:"Atelier",url}]} downloads={[]}/>
          <CodevalancheStudioComposerAnnotationChips chips={chips} onRemove={remove}/>
        </>
      }
      createRoot(document.querySelector("#root")).render(<App/>)
    `,
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    browser, origin: "http://127.0.0.1:4294", viewport: { width: 720, height: 260 }, initialCss: await motionRegressionCss(),
  })
  const tabs = page.getByTestId("codevalanche-browser-tab")
  const chips = page.getByTestId("codevalanche-composer-annotation-chip")
  const targets = []
  const proof = process.env.SESSION_PROOF
  for (const [i, text] of ["Export disponibil", "Export indisponibil"].entries()) {
    const target = await (await browser.newContext({ viewport: { width: 420, height: 180 } })).newPage()
    targets.push(target)
    await target.route("**/*", route => route.request().url() !== url ? route.abort() : route.fulfill({
      contentType: "text/html", body: `<!doctype html><meta charset="utf-8">
        <script>window.__codevalancheInspector={post:f=>{if(f.type==="element_selected")window.pick=f.evidence}}</script>
        <script>${buildCodevalanchePreviewInspectorOverlayScript().replace(/<\/script/gi, "<\\/script")}</script>
        <body style="font:18px system-ui;margin:32px"><button id="export" style="font:inherit;padding:12px">Export</button>
        <p></p><script>window.hits=0;document.querySelector("button").onclick=()=>hits++</script>`,
    }))
    await target.goto(url)
    assert.equal(await target.evaluate("localStorage.state"), undefined)
    await target.evaluate(text => { document.querySelector("p")!.textContent = localStorage.state = text }, text)
    await tabs.nth(i).locator("button").first().click()
    await page.waitForFunction(i => document.querySelectorAll('[data-testid="codevalanche-browser-tab"]')[i].getAttribute("data-active") === "true", i)
    const active = await page.evaluate("active") as string
    await target.evaluate(`window.__codevalanchev2PreviewInspectorReceive({__codevalanchev2PreviewInspector:true,
      type:"set_enabled",enabled:true,previewKey:${JSON.stringify(active)},screenshots:false})`)
    await target.locator("button").click()
    await target.waitForFunction("!!window.pick")
    const evidence = await target.evaluate("pick") as { previewKey: string }
    assert.equal(evidence.previewKey, active)
    await page.evaluate(`window.add(${JSON.stringify(evidence)},"${i}"); window.note(${JSON.stringify(evidence)},${JSON.stringify(text)});void 0`)
    await page.getByText(text, { exact: true }).waitFor()
    const visible = await page.evaluate("window.markers") as { number: number }[]
    t.diagnostic(JSON.stringify({ session: i + 1, visible: visible.map(m => m.number), chips: await chips.allTextContents() }))
    await target.evaluate(`window.__codevalanchev2PreviewInspectorReceive({__codevalanchev2PreviewInspector:true,
      type:"set_pins",pins:${JSON.stringify(visible)}})`)
    await target.mouse.move(400, 150)
    await target.locator("[data-pin-id]").waitFor()
    assert.deepEqual(await target.locator("[data-pin-id]").allTextContents(), [String(i + 1)])
    if (proof) {
      await target.screenshot({ path: proof + "-page" + i + ".png" })
      await page.screenshot({ path: proof + "-ui" + i + ".png" })
    }
    assert.match(await tabs.nth(i).innerText(), new RegExp("Sesiunea " + (i + 1)))
    assert.deepEqual(visible.map(m => m.number), [i + 1])
    assert.equal(await target.evaluate("hits"), 0)
  }
  assert.equal(await chips.count(), 2)
  assert.match(await chips.nth(0).innerText(), /Sesiunea 1[\s\S]*Export disponibil/)
  assert.match(await chips.nth(1).innerText(), /Sesiunea 2[\s\S]*Export indisponibil/)
  assert.match(await page.getByTestId("codevalanche-browser-history-panel").innerText(), /Istoricul proiectului este comun/)
  await tabs.first().locator("button").first().click()
  if (proof) await page.screenshot({ path: proof + "-back.png" })
  assert.deepEqual(await page.evaluate("window.markers.map(m=>m.number)"), [1])
  assert.equal(await targets[0].evaluate("localStorage.state"), "Export disponibil")
  assert.equal(await targets[1].evaluate("localStorage.state"), "Export indisponibil")
  await chips.nth(1).getByTestId("codevalanche-composer-annotation-chip-remove").click()
  assert.equal(await chips.count(), 1)
  await tabs.nth(1).locator("button").first().click()
  assert.deepEqual(await page.evaluate("window.markers"), [])
  await targets[1].evaluate(`window.__codevalanchev2PreviewInspectorReceive({__codevalanchev2PreviewInspector:true,
    type:"set_pins",pins:${JSON.stringify(await page.evaluate("window.markers"))}})`)
  await targets[1].locator("[data-pin-id]").waitFor({ state: "detached" })
  assert.deepEqual(await targets[0].locator("[data-pin-id]").allTextContents(), ["1"])
  assert.deepEqual(errors, [])
})
