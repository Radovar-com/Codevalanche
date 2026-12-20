import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("P17: healthy panels do no fallback translations, even while typing. A second bad resource stays failed once", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "components/ui/icons": CODEVALANCHE_ICON_STUB,
      "lib/codevalanche/errorReports/codevalancheErrorReports": "exports.recordCodevalancheError=()=>window.reports++",
      "lib/localization/codevalancheStudioLocalization": `
        const React = require("react")
        exports.translateCodevalancheStudio = key => key
        exports.useCodevalancheStudioLocalization = () => {
          const locale = React.useSyncExternalStore(subscribe => {
            window.listeners.add(subscribe)
            return () => window.listeners.delete(subscribe)
          }, () => window.locale)
          return { t: key => { window.translations++; return locale + "-" + key } }
        }
      `,
    },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioPanelBoundary as Boundary } from "@/app/studio/_components/CodevalancheStudioPanelBoundary"
      window.translations=0; window.reports=0; window.locale="a"; window.listeners=new Set()
      function Part({id}) {
        if(id.startsWith("bad")) throw Error("synthetic " + id)
        return <span data-testid="resource">{id}</span>
      }
      function App(){
        const [resource, select]=React.useState("first")
        const [draft, type]=React.useState("")
        window.selectResource=select
        return <>
          <textarea value={draft} onChange={event=>type(event.target.value)} />
          {Array.from({length:12},(_,i)=><Boundary key={i} name={"part-"+i} resetKey={resource}>
            {i===0 ? <Part id={resource}/> : <span>{draft}</span>}
          </Boundary>)}
        </>
      }
      createRoot(document.getElementById("root")).render(<App/>)
      window.__ready=true
    `,
  })
  const {page, errors} = await openCodevalancheChromiumBundle(t, script)
  page.setDefaultTimeout(5000)
  const editor = page.locator("textarea")
  const select = (value:string) => page.evaluate(id => (window as any).selectResource(id), value)
  const stats = () => page.evaluate(() => {
    const w=window as any
    return {translations:w.translations, subscriptions:w.listeners.size, reports:w.reports}
  })
  await editor.pressSequentially("abcdefghij")
  const healthy = await stats()
  await select("bad1")
  const notice = page.locator("[data-panel-error]")
  await notice.waitFor()
  assert.equal((await stats()).reports, 1)
  await select("bad2")
  await page.waitForFunction(() => (window as any).reports >= 2)
  await page.keyboard.type("more")
  assert.equal((await stats()).reports, 2)
  assert.equal(await notice.count(), 1)
  await page.evaluate(() => {
    const w=window as any
    w.locale="b"
    for(const notify of [...w.listeners]) notify()
  })
  await notice.getByRole("button", {name:"b-studio.core.tryAgain"}).waitFor()
  assert.match(await notice.innerText(), /b-studio.core.panelCouldNotBeDisplayed/)
  assert.equal((await stats()).reports, 2)
  await select("healthy")
  await notice.waitFor({state:"detached"})
  assert.equal(await page.getByTestId("resource").innerText(), "healthy")
  assert.equal(await editor.inputValue(), "abcdefghijmore")
  assert.deepEqual(errors.filter(e => !e.includes("synthetic bad")), [])
  assert.deepEqual(healthy, {translations:0,subscriptions:0,reports:0})
  assert.equal((await stats()).subscriptions, 0)
})
