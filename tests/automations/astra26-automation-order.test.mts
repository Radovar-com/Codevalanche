import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("420px automation list keeps the model readable and Delete separate at the end of the tab order", async t => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioAutomationList } from "@/app/studio/_components/codevalancheStudioAutomationList"
      import { TooltipProvider } from "@/components/ui/tooltip"
      const item = (id, name) => ({
        automation: { id, name, modelId: "provider:international_release_summarizer_large_instruct_longcontext_v123", trigger: { type:"manual" }, enabled:true, retryPolicy:{ strategy:"none", maxAttempts:1 }, revision:1 },
        running:false, lastRun:id === "east" ? { runId:"review", automationId:id, startedAt:"2026-12-01T10:00:00Z", outcome:"waiting_review", triggerFired:"manual" } : null,
      })
      const items = ["west", "east"].map(id => item(id, "Review_Staged_Changes_International_Release_" + id.toUpperCase()))
      window.fetch = async url => {
        if (String(url).endsWith("/api/codevalanche-desktop/settings")) return Response.json({})
        throw Error("Unexpected request " + url)
      }
      window.invoked = []
      function Fixture(){
        const [expanded, setExpanded] = React.useState(null)
        return <TooltipProvider><main style={{maxWidth:420, margin:"20px auto"}}>
          <CodevalancheStudioAutomationList items={items} models={[]} nowMs={Date.now()} expandedRunsFor={expanded}
            expandedRuns={[]} onToggleRuns={id => setExpanded(id === expanded ? null : id)}
            pendingRunId={null} pendingCancelId={null} pendingRetryRunId={null} onEdit={()=>window.invoked.push("edit")} onToggleEnabled={()=>window.invoked.push("toggle")}
            onDelete={()=>window.invoked.push("delete")} onRunNow={item => window.invoked.push(item.automation.id)} />
        </main></TooltipProvider>
      }
      createRoot(document.getElementById("root")).render(<Fixture/>)
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    initialCss: await onboardingBrowserCss(), viewport: {width:420,height:680}, language:"en", theme:"light",
  })
  page.setDefaultTimeout(6000)
  const switches = page.getByRole("switch")
  const run = page.getByRole("button", {name:"Run now",exact:true})
  const history = page.getByRole("button", {name:"View runs",exact:true})
  const edit = page.getByRole("button", {name:"Edit",exact:true})
  const remove = page.getByRole("button", {name:"Delete",exact:true})
  const titles = page.locator("p").filter({hasText:"Review_Staged_"})
  const models = page.locator("p").filter({hasText:"provider:international_"})
  await titles.last().waitFor()
  const shot = async (n:number) => {
    if (shotsFolder) await page.screenshot({path:shotsFolder+"/automation-order-"+n+".png",animations:"disabled"})
  }
  await shot(1)
  const names = await titles.evaluateAll(nodes => nodes.map(node => {
    const text = node.firstChild!
    const range = document.createRange()
    range.setStart(text,text.textContent!.length-4)
    range.setEnd(text,text.textContent!.length)
    const suffix = range.getBoundingClientRect(), box = node.getBoundingClientRect()
    return suffix.width > 0 && suffix.left >= box.left-1 && suffix.right <= box.right+1 && suffix.bottom <= box.bottom+1
      ? range.toString() : ""
  }))
  const fit = await models.evaluateAll(nodes => nodes.map(node => node.scrollWidth <= node.clientWidth+1))
  const separate = []
  for (const i of [0,1]) {
    const title = (await titles.nth(i).boundingBox())!
    const start = (await run.nth(i).boundingBox())!
    const pencil = (await edit.nth(i).boundingBox())!
    const trash = (await remove.nth(i).boundingBox())!
    assert.ok(start.y < title.y+title.height && start.x+start.width <= 420)
    separate.push(trash.x >= pencil.x+pencil.width+trash.width && trash.x+trash.width <= 420)
    for (const control of [switches,run,history,edit,remove]) {
      await page.keyboard.press("Tab")
      assert.ok(await control.nth(i).evaluate(b => b === document.activeElement))
      if (i===0 && control===run) await shot(2)
      if (i===0 && control===remove) await shot(3)
    }
  }
  for (let n=0;n<3;n++) await page.keyboard.press("Shift+Tab")
  assert.ok(await run.last().evaluate(b => b === document.activeElement))
  await page.keyboard.press("Enter")
  assert.deepEqual(await page.evaluate(() => (window as unknown as {invoked:string[]}).invoked),["east"])
  assert.deepEqual(errors,[])
  assert.deepEqual({names,fit,separate},{names:["WEST","EAST"],fit:[true,true],separate:[true,true]})
})
