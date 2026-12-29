import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

type ScopeFixture = {
  reads: string[], writes: unknown[], refuse(): void, completeSouth(): void
}

test("A late automation refusal cannot request another project's folder or discard its incoming list", async t => {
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
      const item = id => row(saved({id:"review", name:"Review "+id, modelId:"auto", enabled:true,
        trigger:{type:"manual"}, revision:1}),{
        running:false, runningRunId:null, nextRunAt:null, lastRun:null })
      window.reads = []
      window.writes = []
      const south = new Promise(resolve=>{window.completeSouth=resolve})
      window.fetch = async (url,init) => {
        const {pathname,searchParams} = new URL(url, location.href)
        const method = init?.method ?? "GET"
        if (method === "PATCH" && pathname.endsWith("/automations/review")) {
          window.writes.push(JSON.parse(init.body))
          return new Promise(resolve=>{
            window.refuse = () => resolve(Response.json({ok:false,error:"automation_update_refused"},{status:409}))
          })
        }
        if (method !== "GET") throw Error("Unexpected write")
        if (!pathname.endsWith("/automations")) return Response.json({ok:true,models:[]})
        const id = searchParams.get("workspaceId"), root = searchParams.get("workspaceRoot")
        window.reads.push(id+":"+root)
        if (root !== "/"+id) return Response.json({ok:false,error:"wrong_project"},{status:409})
        if (id === "South") await south
        return Response.json({ok:true,items:[item(id)]})
      }
      document.body.insertAdjacentHTML("beforeend",'<div id="codevalanche-studio-board-slot"></div>')
      createRoot(document.getElementById("root")).render(<TooltipProvider>
        <CodevalancheStudioAutomationsBoard workspaces={workspaces} selectedWorkspaceId="North" onClose={()=>{}}/>
      </TooltipProvider>)
      window.__ready = true
    `,
  })
  const {page,errors} = await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),viewport:{width:960,height:680},theme:"light",language:"en",origin:"https://scoped-automation.test",
  })
  page.setDefaultTimeout(7500)
  const shot = async (n:number) => {
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/automation-return-"+n+".png",animations:"disabled"})
  }
  const choose = async (name:string) => {
    await page.getByRole("combobox",{name:"Runs in"}).click()
    await page.getByRole("option",{name:"Atlas "+name}).click()
  }
  const answer = (action:"refuse"|"completeSouth") => page.evaluate(async action=>{
    const fixture = window as unknown as ScopeFixture
    fixture[action]()
    await new Promise<void>(resolve => requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())))
  },action)
  const toggle = page.getByRole("switch")
  const error = page.getByText("Could not update the automation.",{exact:true})
  const north = page.getByText("Review North",{exact:true})
  const south = page.getByText("Review South",{exact:true})
  await north.waitFor()
  await toggle.click()
  await page.waitForFunction(()=>(window as unknown as ScopeFixture).writes.length===1)
  await shot(1)
  await choose("South")
  await page.waitForFunction(()=>(window as unknown as ScopeFixture).reads.includes("South:/South"))
  await answer("refuse")
  await shot(2)
  await answer("completeSouth")
  await shot(3)
  const returned = {
    seesSouth:await south.isVisible(),seesNorth:await north.isVisible(),wrongError:await error.isVisible(),
    mixedReads:await page.evaluate(()=>(window as unknown as ScopeFixture).reads.filter(pair=>pair!=="North:/North" && pair!=="South:/South")),
  }
  await choose("North")
  await north.waitFor()
  assert.equal(await toggle.getAttribute("aria-checked"),"true")
  await toggle.click()
  await page.waitForFunction(()=>(window as unknown as ScopeFixture).writes.length===2)
  await answer("refuse")
  await error.waitFor()
  await shot(4)
  const change = {workspaceId:"North",workspaceRoot:"/North",enabled:false}
  assert.deepEqual(await page.evaluate(()=>(window as unknown as ScopeFixture).writes),[change,change])
  assert.deepEqual(errors,[])
  assert.deepEqual(returned,{seesSouth:true,seesNorth:false,wrongError:false,mixedReads:[]})
})
