import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

type RetryFixture = { calls: unknown[]; rejectRun(id: string): void }

test("Overlapping retries retain their own pending state until each answer arrives", async t => {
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
        for (const req of responses.filter(r=>r.runId===id)) {
          req.resolve(Response.json({ok:false,error:"previous_run_running"},{status:409}))
        }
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
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/retry-overlap-"+n+".png",animations:"disabled"})
  }
  await page.getByRole("button",{name:"Review staged changes",exact:true}).click()
  await retry("a").waitFor()
  await shot(1)
  await retry("a").press("Enter")
  await pending("a").waitFor()
  await latest("b").press("Enter")
  await pending("b").waitFor()
  await shot(2)
  const both = [await pending("a").count(),await pending("b").count()]
  await reject("b")
  await retry("b").waitFor()
  await page.getByText("This automation is already running.",{exact:true}).first().waitFor()
  await shot(3)
  const firstActions = [await retry("a").count(),await latest("a").count()]
  assert.ok(await latest("b").isVisible())
  const firstOnly = [await pending("a").count(),await pending("b").count()]
  // The earlier action is still outstanding. Try the other option if it has reappeared.
  if (await latest("a").isVisible()) await latest("a").press("Enter")
  await reject("a")
  await latest("a").waitFor()
  await retry("a").waitFor()
  await shot(4)
  const calls = await page.evaluate(()=>(window as unknown as RetryFixture).calls)
  assert.deepEqual(errors,[])
  assert.deepEqual({both,firstOnly,calls},{both:[1,1],firstOnly:[1,0],calls:[["w","a",false],["w","b",true]]})
  assert.deepEqual(firstActions,[0,0],"A refusal of B must not enable either action for A")
})
