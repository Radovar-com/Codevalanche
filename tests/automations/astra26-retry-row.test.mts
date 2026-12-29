import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

type RetryFixture = { calls: unknown[]; rejectRun(id: string): void }

test("Each Retry refusal stays with its own run and clears independently, with no duplicate banner", async t => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import {automationDefinitionReply as definition, automationReply as saved, automationRunReply as ran, automationRowReply as row} from "@/tests/_helpers/automationReplies"
      import { CodevalancheStudioAutomationsBoard } from "@/app/studio/_components/CodevalancheStudioAutomationsDialog"
      import { TooltipProvider } from "@/components/ui/tooltip"
      const automation = saved({id:"qa",name:"Review staged changes",modelId:"auto",enabled:true,trigger:{type:"manual"},revision:1})
      const runs = ["a","b"].map((runId,i)=>ran({
        runId, automationId:"qa", startedAt:"2026-12-0"+(3-i)+"T10:00:00Z", triggerFired:"manual",
        outcome:"failed", definition:definition(automation), summary:i?"Release notes":"Translations"
      }))
      const items = [row(automation,{lastRun:runs[0]})]
      const responses = []
      window.calls = []
      window.fetch = async (url, init) => {
        if ((init?.method ?? "GET") === "GET") return Response.json({ok:true,items,models:[],runs,occurrences:[]})
        if (String(url).endsWith("/automations/qa/retry") && init.method === "POST") {
          const {workspaceId,runId,useLatestDefinition} = JSON.parse(init.body)
          window.calls.push([workspaceId,runId,useLatestDefinition])
          return new Promise(resolve => responses.push({runId,resolve}))
        }
        window.calls.push("Unexpected write")
        throw Error("Unexpected write")
      }
      window.rejectRun = id => {
        const req = responses.find(r=>r.runId===id && !r.finished)
        req.finished = true
        const error = id === "a" ? "automation_changed" : "previous_run_running"
        req.resolve(Response.json({ok:false,error},{status:409}))
      }
      document.body.insertAdjacentHTML("beforeend", '<div id="codevalanche-studio-board-slot"></div>')
      const workspace = {id:"w", name:"Atlas", rootDir:"/w", slug:"atlas", createdAt:"2026-01-01T00:00:00Z", updatedAt:"2026-01-01T00:00:00Z"}
      createRoot(document.getElementById("root")).render(<TooltipProvider>
        <CodevalancheStudioAutomationsBoard workspaces={[workspace]} selectedWorkspaceId="w" onClose={() => {}} />
      </TooltipProvider>)
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    initialCss:await onboardingBrowserCss(), viewport:{width:960,height:680}, language:"en", theme:"light",
  })
  page.setDefaultTimeout(6000)
  const retry = (id:string) => page.getByTestId("automation-retry-"+id)
  const latest = (id:string) => page.getByTestId("automation-retry-latest-"+id)
  const pending = (id:string) => page.getByTestId("automation-run-group-"+id).getByRole("status").filter({hasText:"Loading"})
  const reject = (id:string) => page.evaluate(id=>(window as unknown as RetryFixture).rejectRun(id),id)
  const shot = async (n:number) => {
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/retry-row-"+n+".png",animations:"disabled"})
  }
  const a = "This automation changed while starting. Try again to use its current settings."
  const b = "This automation is already running."
  const row = (id:string) => page.getByTestId("automation-run-group-"+id)
  const snapshot = async () => ({
    rowA:await row("a").getByRole("alert").getByTestId("automation-error-message").allInnerTexts(),
    rowB:await row("b").getByRole("alert").getByTestId("automation-error-message").allInnerTexts(),
    alerts:await page.getByRole("alert").count(),
    copies:[await page.getByText(a,{exact:true}).count(),await page.getByText(b,{exact:true}).count()],
  })
  await page.getByRole("button",{name:"Review staged changes",exact:true}).click()
  await row("a").getByText("Translations",{exact:true}).waitFor()
  await row("b").getByText("Release notes",{exact:true}).waitFor()
  await retry("a").press("Enter")
  await pending("a").waitFor()
  await latest("b").press("Enter")
  await pending("b").waitFor()
  await shot(1)
  await reject("b")
  await retry("b").waitFor()
  await page.getByText(b,{exact:true}).first().waitFor()
  await shot(2)
  const second = await snapshot()
  assert.equal(await pending("a").count(),1)
  await reject("a")
  await retry("a").waitFor()
  await page.getByText(a,{exact:true}).first().waitFor()
  await shot(3)
  const both = await snapshot()
  await retry("b").press("Enter")
  await pending("b").waitFor()
  await shot(4)
  const again = await snapshot()
  await reject("b")
  await retry("b").waitFor()
  await page.getByText(b,{exact:true}).first().waitFor()
  await shot(5)
  const restored = await snapshot()
  assert.equal(await page.getByTestId("automation-page").count(),1)
  assert.deepEqual(await page.evaluate(()=>(window as unknown as RetryFixture).calls),[
    ["w","a",false],["w","b",true],["w","b",false],
  ])
  assert.deepEqual(errors,[])
  const two = {rowA:[a],rowB:[b],alerts:2,copies:[1,1]}
  assert.deepEqual({second,both,again,restored},{
    second:{rowA:[],rowB:[b],alerts:1,copies:[0,1]},
    both:two,
    again:{rowA:[a],rowB:[],alerts:1,copies:[1,0]},
    restored:two,
  })
})
