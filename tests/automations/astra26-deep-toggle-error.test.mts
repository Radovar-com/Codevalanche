import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

type ToggleFixture = { calls:unknown[], unexpected:string[], reply():void }

test("Automations: after HTTP 409 the same focused Pause can retry and keeps its own history", async t => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import {automationReply as saved, automationRunReply as ran, automationRowReply as row} from "@/tests/_helpers/automationReplies"
      import { CodevalancheStudioAutomationsBoard } from "@/app/studio/_components/CodevalancheStudioAutomationsDialog"
      import { TooltipProvider } from "@/components/ui/tooltip"
      const workspace = {id:"north",name:"North",slug:"north",rootDir:"/north",createdAt:"2026-01-01T00:00:00Z",updatedAt:"2026-01-01T00:00:00Z"}
      const automation = saved({id:"invoices",name:"Invoices",modelId:"auto",enabled:true,trigger:{type:"manual"},revision:1})
      const run = ran({runId:"batch",automationId:"invoices",startedAt:"2026-12-03T10:00:00Z",
        triggerFired:"manual",outcome:"success",definition:{...automation},summary:"December invoices"})
      window.calls = []
      window.unexpected = []
      let refused = false
      window.fetch = async (url,init) => {
        const {pathname} = new URL(url,location.href)
        const method = init?.method ?? "GET"
        if(method==="GET") {
          if(pathname.endsWith("/automations/runs")) {
            if(refused) return Response.json({ok:false,error:"automation_history_unavailable"},{status:503})
            return Response.json({ok:true,runs:[run],occurrences:[]})
          }
          return Response.json({ok:true,models:[],items:[row(automation)]})
        }
        if(method!=="PATCH" || !pathname.endsWith("/automations/invoices")) {
          window.unexpected.push(method+" "+pathname)
          throw Error("Unexpected request")
        }
        const body = JSON.parse(init.body)
        window.calls.push(body)
        const first = window.calls.length===1
        return new Promise(resolve=>{
          window.reply = ()=>{
            refused = first
            if(first) return resolve(Response.json({ok:false,error:"automation_update_refused"},{status:409}))
            automation.enabled = body.enabled
            automation.revision++
            resolve(Response.json({ok:true,automation}))
          }
        })
      }
      document.body.insertAdjacentHTML("beforeend",'<div id="codevalanche-studio-board-slot"></div>')
      createRoot(document.getElementById("root")).render(<TooltipProvider>
        <CodevalancheStudioAutomationsBoard workspaces={[workspace]} selectedWorkspaceId="north" onClose={()=>{}}/>
      </TooltipProvider>)
      window.__ready = true
    `,
  })
  const {page,errors} = await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),viewport:{width:960,height:850},theme:"light",language:"en",
  })
  page.setDefaultTimeout(7500)
  const shot = async (n:number) => {
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/deep-toggle-error-"+n+".png",animations:"disabled"})
  }
  const toggle = page.getByTestId("automation-pause")
  const error = page.getByText("Could not update the automation.",{exact:true})
  const run = page.getByTestId("automation-run-group-batch").getByText("December invoices",{exact:true})
  const historyError = page.getByTestId("automation-history-error")
  const reply = () => page.evaluate(()=>(window as unknown as ToggleFixture).reply())
  await page.getByRole("button",{name:"Invoices",exact:true}).click()
  await run.waitFor()
  await toggle.press("Space")
  await page.waitForFunction(()=>(window as unknown as ToggleFixture).calls.length===1)
  await shot(1)
  await reply()
  await error.waitFor()
  await historyError.waitFor()
  await shot(2)
  assert.equal(await run.isVisible(),true)
  assert.equal(await toggle.innerText(),"Pause")
  assert.equal(await toggle.isEnabled(),true)
  assert.equal(await toggle.evaluate(node=>node===document.activeElement),true)
  await page.keyboard.press("Space")
  await page.waitForFunction(()=>(window as unknown as ToggleFixture).calls.length===2)
  await error.waitFor({state:"hidden"})
  await shot(3)
  await reply()
  await toggle.getByText("Resume",{exact:true}).waitFor()
  await historyError.waitFor({state:"hidden"})
  await shot(4)
  assert.equal(await run.isVisible(),true)
  assert.equal(await toggle.isEnabled(),true)
  assert.equal(await error.isVisible(),false)
  const change = {workspaceId:"north",workspaceRoot:"/north",enabled:false}
  const result = await page.evaluate(()=>{
    const {calls,unexpected}=window as unknown as ToggleFixture
    return {calls,unexpected}
  })
  assert.deepEqual(result,{calls:[change,change],unexpected:[]})
  assert.deepEqual(errors,[])
})
