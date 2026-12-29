import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

type ScopeFixture = {
  northFrames: string[], reads: string[], writes: unknown[], refuse(): void, completeSouth(): void
}

test("A visible automation refusal belongs only to its source project during navigation", async t => {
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
      window.northFrames = []
      const observe = () => {
        if (document.querySelector('[role="combobox"]')?.textContent?.includes("Atlas South")
          && document.body.innerText.includes("Review North")) window.northFrames.push("Review North")
        requestAnimationFrame(observe)
      }
      requestAnimationFrame(observe)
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
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/automation-scope-"+n+".png",animations:"disabled"})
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
  await answer("refuse")
  await error.waitFor()
  await page.waitForFunction(() => {
    let line:HTMLElement|null = document.querySelector('[data-testid="automation-error-message"]')
    if(!line) return false
    for(;line;line=line.parentElement) if(Number(getComputedStyle(line).opacity)<0.99) return false
    return true
  })
  await shot(1)
  await choose("South")
  await page.waitForFunction(()=>(window as unknown as ScopeFixture).reads.includes("South:/South"))
  await north.waitFor({state:"detached"})
  await shot(2)
  const loading = {oldError:await error.isVisible(),oldSwitch:await toggle.isVisible()}
  await answer("completeSouth")
  await south.waitFor()
  await shot(3)
  const ready = {oldError:await error.isVisible(),oldRow:await north.isVisible()}
  const state = await page.evaluate(()=>{
    const fixture = window as unknown as ScopeFixture
    return {frames:fixture.northFrames.length,writes:fixture.writes}
  })
  t.diagnostic("South animation frames containing Review North: "+state.frames)
  assert.deepEqual(state.writes,[{workspaceId:"North",workspaceRoot:"/North",enabled:false}])
  assert.deepEqual(errors,[])
  assert.deepEqual({loading,ready,frames:state.frames},{
    loading:{oldError:false,oldSwitch:false},ready:{oldError:false,oldRow:false},frames:0,
  })
})
