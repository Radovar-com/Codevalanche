// The Antigravity limits card asks once when it opens and on Refresh. A read that is never answered ends after
// 20 s, and a read that failed is not "Antigravity has not reported its limits yet". The real card is mounted;
// only its fetch is replaced, answering as codevalanche-ai-connections/src/usage/mod.rs does.
import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const script = buildCodevalancheChromiumBundle({ entry: `
  import React from "react"
  import {createRoot} from "react-dom/client"
  import {AiConnectionAntigravityLimits} from "@/app/studio/settings/_components/AiConnectionAntigravityLimits"
  import {CodevalancheDesktopSettingsSectionActivityProvider as Active} from "@/app/studio/settings/_components/codevalancheDesktopSettingsSectionActivity"
  const pageFetch=window.fetch.bind(window)
  window.fetch=(url,init)=>String(url).includes("/api/codevalanche-desktop/settings")?Promise.resolve(Response.json({ok:true,settings:{}})):pageFetch(url,init)
  window.reads=0
  const read=async(url,options)=>{
    window.reads+=1
    const mode=window.mode
    if(mode==="refused")return new Response("{}",{status:503})
    if(mode==="offline")throw new TypeError("Failed to fetch")
    if(mode==="silent")return new Promise((_,reject)=>options.signal.addEventListener("abort",()=>reject(options.signal.reason)))
    const now=Date.now()
    const providers=mode==="none"?{}:{antigravity:{rateLimitObservedAt:now,rateLimitWindows:[{windowName:"five_hour_gemini",windowMinutes:300,usedPercent:25,observedAt:now,resetsAt:now/1000+3600}]}}
    return Response.json({ok:true,providers,connections:{},codexResetCredits:null,defaultSourceBindings:{}})
  }
  function App(){const[open,setOpen]=React.useState(false);window.open=mode=>{window.mode=mode;setOpen(true)};return <Active active>{open?<AiConnectionAntigravityLimits fetchImpl={read}/>:null}</Active>}
  createRoot(document.getElementById("root")).render(<App/>)
  window.__ready=true
` })

for (const failure of ["silent", "refused", "offline"] as const) {
  test(`a limits read that is ${failure} ends, says so and can be tried again`, async t => {
    const { page, errors } = await openCodevalancheChromiumBundle(t, await script, { fakeClock: true })
    page.setDefaultTimeout(5000)
    const card = page.getByTestId("ai-connection-antigravity-limits")
    await page.evaluate(`window.open(${JSON.stringify(failure)})`)
    await page.waitForFunction("window.reads===1")
    if (failure === "silent") {
      await card.getByText("Checking").waitFor()
      await page.clock.runFor(21_000)
    }
    await card.getByRole("button", { name: "Refresh" }).waitFor()
    await card.getByText("Status unavailable").waitFor()
    assert.doesNotMatch(await card.innerText(), /has not reported its limits yet/)

    await page.evaluate("window.mode='good'")
    await card.getByRole("button", { name: "Refresh" }).click()
    await card.getByText(/75% left/).waitFor()
    assert.doesNotMatch(await card.innerText(), /Status unavailable/)
    assert.deepEqual(errors, [])
  })
}

test("an answer without Antigravity limits still says they were not reported yet", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await script, { fakeClock: true })
  page.setDefaultTimeout(5000)
  await page.evaluate("window.open('none')")
  await page.getByText("Antigravity has not reported its limits yet.").waitFor()
  assert.deepEqual(errors, [])
})
