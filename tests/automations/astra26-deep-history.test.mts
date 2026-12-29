import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

type HistoryFixture = { refreshProjects():void, refuse():void, opened:string[], writes:string[], historyReads:string[] }

test("Automations: a changed project list cannot show or open the previous project's runs", async t => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import {automationReply as saved, automationRunReply as ran, automationRowReply as row} from "@/tests/_helpers/automationReplies"
      import { CodevalancheStudioAutomationsBoard } from "@/app/studio/_components/CodevalancheStudioAutomationsDialog"
      import { TooltipProvider } from "@/components/ui/tooltip"
      const workspaces = ["North","South"].map(id=>({
        id, name:"Atlas "+id, slug:id.toLowerCase(), rootDir:"/"+id, createdAt:"2026-01-01T00:00:00Z", updatedAt:"2026-01-01T00:00:00Z"
      }))
      window.opened = []
      window.writes = []
      window.historyReads = []
      const gate = new Promise(resolve=>{window.refuse=resolve})
      let recovered = false
      window.fetch = async (url,init) => {
        const {pathname,searchParams} = new URL(url, location.href)
        const method = init?.method ?? "GET"
        if (method !== "GET") {window.writes.push(method+" "+pathname); throw Error("Unexpected write")}
        if (!pathname.includes("/automations")) return Response.json({ok:true,models:[]})
        const id = searchParams.get("workspaceId")
        if (searchParams.get("workspaceRoot")!=="/"+id) throw Error("Mixed workspace")
        const automation = saved({id:"qa",name:"Review "+id,modelId:"auto",enabled:true,trigger:{type:"manual"},revision:1})
        if (pathname.endsWith("/runs")) {
          window.historyReads.push(id+":"+searchParams.get("automationId"))
          if(id==="South" && !recovered) {
            await gate
            recovered = true
            return Response.json({ok:false,error:"automation_history_unavailable"},{status:503})
          }
          return Response.json({ok:true,runs:[ran({runId:"run-"+id, conversationId:"thread-"+id, automationId:"qa",
            startedAt:"2026-12-03T10:00:00Z", triggerFired:"manual", outcome:"success", definition:automation,
            summary:"Report from "+id})],occurrences:[]})
        }
        return Response.json({ok:true,items:[row(automation)]})
      }
      document.body.insertAdjacentHTML("beforeend",'<div id="codevalanche-studio-board-slot"></div>')
      const root = createRoot(document.getElementById("root"))
      const render = projects=>root.render(<TooltipProvider>
        <CodevalancheStudioAutomationsBoard workspaces={projects} selectedWorkspaceId="South" onClose={()=>{}}
          onOpenConversation={({workspaceId,conversationId})=>window.opened.push(workspaceId+":"+conversationId)} />
      </TooltipProvider>)
      window.refreshProjects = ()=>render(workspaces.filter(w=>w.id==="South"))
      render(workspaces)
      window.__ready = true
    `,
  })
  const {page,errors} = await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),viewport:{width:960,height:760},theme:"light",language:"en",
  })
  page.setDefaultTimeout(7500)
  const shot = async (n:number) => {
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/deep-history-"+n+".png",animations:"disabled"})
  }
  const open = (id:string) => page.getByRole("button",{name:"Review "+id,exact:true}).click()
  const old = page.getByTestId("automation-run-group-run-North")
  const current = page.getByTestId("automation-run-group-run-South")
  const south = page.getByText("Review South",{exact:true})
  const failure = page.getByTestId("automation-history-error")
  await south.waitFor()
  await page.getByRole("combobox",{name:"Runs in"}).click()
  await page.getByRole("option",{name:"Atlas North"}).click()
  await page.getByRole("listbox").waitFor({state:"detached"})
  await page.getByText("Review North",{exact:true}).waitFor()
  await open("North")
  try {
    await old.getByText("Report from North",{exact:true}).waitFor()
  } catch (error) {
    await shot(0)
    t.diagnostic(JSON.stringify({reads:await page.evaluate(()=>(window as unknown as HistoryFixture).historyReads),
      content:await page.locator("body").innerText(),errors}))
    throw error
  }
  await shot(1)
  await page.evaluate(()=>(window as unknown as HistoryFixture).refreshProjects())
  await south.waitFor()
  assert.equal(await page.getByTestId("automation-page").count(),0,"the page of a project that is gone gives way to the list")
  await open("South")
  await page.waitForFunction(()=>(window as unknown as HistoryFixture).historyReads.includes("South:qa"))
  await shot(2)
  const duringLoad = await old.isVisible()
  await page.evaluate(()=>(window as unknown as HistoryFixture).refuse())
  await failure.waitFor()
  await shot(3)
  const afterFailure = await old.isVisible()
  if(afterFailure) await old.getByRole("button").press("Enter")
  await failure.getByRole("button",{name:"Retry",exact:true}).press("Enter")
  await current.getByText("Report from South",{exact:true}).waitFor()
  await shot(4)
  await current.getByRole("button").press("Enter")
  const result = await page.evaluate(()=>{
    const {opened,writes}=window as unknown as HistoryFixture
    return {opened,writes}
  })
  assert.deepEqual(errors,[])
  assert.deepEqual({duringLoad,afterFailure,...result},{duringLoad:false,afterFailure:false,opened:["South:thread-South"],writes:[]})
})
