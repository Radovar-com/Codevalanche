import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

type CancelFixture = {
  reads: string[], writes: unknown[], refuse: Record<string,()=>void>
}

test("Cancel for an active automation is isolated across projects with the same automation name and ID", async t => {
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
        running:true, runningRunId:'run-'+id, nextRunAt:null, lastRun:null })
      window.reads = []
      window.writes = []
      window.refuse = {}
      window.fetch = async (url,init) => {
        const {pathname,searchParams} = new URL(url, location.href)
        const method = init?.method ?? "GET"
        if (method === "POST" && pathname.endsWith("/automations/review/cancel")) {
          const body = JSON.parse(init.body)
          window.writes.push(body)
          return new Promise(resolve=>{
            window.refuse[body.workspaceId] = () => resolve(Response.json({ok:false,error:"automation_cancel_refused"},{status:409}))
          })
        }
        if (method !== "GET") throw Error("Unexpected write")
        if (!pathname.endsWith("/automations")) return Response.json({ok:true,models:[]})
        const id = searchParams.get("workspaceId"), root = searchParams.get("workspaceRoot")
        window.reads.push(id+":"+root)
        if (root !== "/"+id) return Response.json({ok:false,error:"wrong_project"},{status:409})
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
    initialCss:await onboardingBrowserCss(),viewport:{width:960,height:680},theme:"light",language:"en",origin:"https://cancel-automation.test",
  })
  page.setDefaultTimeout(7500)
  const shot = async (n:number) => {
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/automation-cancel-"+n+".png",animations:"disabled"})
  }
  const open = (name:string) => page.getByRole("button",{name:"Review "+name,exact:true}).click()
  const choose = async (name:string) => {
    await page.getByTestId("board-back").click()
    await open(name)
  }
  const settle = (project:string) => page.evaluate(async project=>{
    const fixture = window as unknown as CancelFixture
    fixture.refuse[project]?.()
    await new Promise<void>(resolve => requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())))
  },project)
  const cancel = page.getByTestId("automation-cancel-review")
  const busy = async () => await cancel.getAttribute("aria-busy") === "true"
  const error = page.locator('[data-slot="banner"]').getByTestId("automation-error-message")
  await open("North")
  await page.getByRole("heading",{name:"Review North"}).waitFor()
  await cancel.click()
  await page.waitForFunction(()=>(window as unknown as CancelFixture).writes.length===1)
  await shot(1)
  assert.equal(await busy(),true)
  await choose("South")
  await page.getByRole("heading",{name:"Review South"}).waitFor()
  await shot(2)
  const southBlocked = await busy()
  await cancel.click()
  const southPending = await busy()
  await settle("North")
  await shot(3)
  const afterNorth = {busy:await busy(),oldError:await error.isVisible()}
  const state = await page.evaluate(()=>{
    const fixture = window as unknown as CancelFixture
    return {writes:fixture.writes, mixed:fixture.reads.filter(read=>read!=="North:/North" && read!=="South:/South")}
  })
  if (state.writes.length === 2) {
    await cancel.click()
    await settle("South")
    await error.waitFor()
    await page.waitForFunction(() => {
      let line:HTMLElement|null = document.querySelector('[data-slot="banner"] [data-testid="automation-error-message"]')
      if(!line) return false
      for(;line;line=line.parentElement) if(Number(getComputedStyle(line).opacity)<0.99) return false
      return true
    })
    await shot(4)
    assert.equal(await busy(),false)
    assert.equal(await page.evaluate(()=>(window as unknown as CancelFixture).writes.length),2)
  }
  assert.deepEqual(errors,[])
  assert.deepEqual({southBlocked,southPending,afterNorth,...state},{
    southBlocked:false,southPending:true,afterNorth:{busy:true,oldError:false},mixed:[],
    writes:["North","South"].map(id=>({workspaceId:id,workspaceRoot:"/"+id,runId:"run-"+id})),
  })
})
