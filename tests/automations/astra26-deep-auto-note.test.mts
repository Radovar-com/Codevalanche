import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle,openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

type AutoFixture = { reads:string[], unexpected:string[], refuse():void }

test("Automations: one creation action beside the ideas, a quiet healthy scheduler and a retry that names its project", async t=>{
  const script=await buildCodevalancheChromiumBundle({
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {automationReply as saved, automationRunReply as ran, automationRowReply as row} from "@/tests/_helpers/automationReplies"
      import {CodevalancheStudioAutomationsBoard} from "@/app/studio/_components/CodevalancheStudioAutomationsDialog"
      import {TooltipProvider} from "@/components/ui/tooltip"
      const workspaces=["North","South"].map(id=>({
        id,name:"Atlas "+id,slug:id.toLowerCase(),rootDir:"/"+id,createdAt:"2026-01-01T00:00:00Z",updatedAt:"2026-01-01T00:00:00Z"
      }))
      window.reads=[]
      window.unexpected=[]
      const gate=new Promise(resolve=>{window.refuse=resolve})
      window.fetch=async (url,init)=>{
        const {pathname,searchParams}=new URL(url,location.href)
        const method=init?.method ?? "GET"
        if(method!=="GET") {window.unexpected.push(method+" "+pathname);throw Error("Unexpected write")}
        if(!pathname.endsWith("/automations")) return Response.json({ok:true,models:[]})
        const id=searchParams.get("workspaceId")
        const root=searchParams.get("workspaceRoot")
        const seen=window.reads.includes(id+":"+root)
        window.reads.push(id+":"+root)
        if(id==="South" && !seen) {
          await gate
          return Response.json({ok:false,error:"automation_list_unavailable"},{status:503})
        }
        const health={schedulerAlive:true,lastTickAt:new Date(Date.now()-10000).toISOString(),lastTickError:null,
          lastTickFired:0,lastTickSkipped:0,runningCount:0,runningRunIds:[],automationErrors:[],evidenceErrors:[]}
        const item=row(saved({id:"review",name:"Daily review",modelId:"auto",enabled:true,
          trigger:{type:"manual"},revision:1}),{
          running:false,runningRunId:null,nextRunAt:null,lastRun:null})
        return Response.json({ok:true,items:id==="North"?[]:[item],health})
      }
      document.body.insertAdjacentHTML("beforeend",'<div id="codevalanche-studio-board-slot"></div>')
      createRoot(document.getElementById("root")).render(<TooltipProvider>
        <CodevalancheStudioAutomationsBoard workspaces={workspaces} selectedWorkspaceId="North" onClose={()=>{}}/>
      </TooltipProvider>)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),viewport:{width:1848,height:920},theme:"light",language:"en",
  })
  page.setDefaultTimeout(7500)
  const shot=async(n:number)=>{
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/deep-auto-note-"+n+".png",animations:"disabled"})
  }
  const board=page.getByTestId("board-automations")
  const local=board.getByText(/^Local automations run while Codevalanche is open/)
  const active=board.getByText(/^Scheduler active/i)
  const north=board.getByText("Atlas North",{exact:true})
  const south=board.getByText("Atlas South",{exact:true})
  const project=board.getByRole("combobox",{name:"Runs in"})
  const create=board.getByRole("button",{name:/^New( automation)?$/i})
  const empty=board.getByTestId("automation-ideas")
  const retry=board.getByRole("button",{name:"Retry",exact:true})
  const fits=()=>board.evaluate(node=>Array.from(node.querySelectorAll(".cv-board-content,.cv-board-automations,[data-slot=banner]"))
    .every(el=>el.scrollWidth<=el.clientWidth+1))
  await create.waitFor()
  await page.waitForFunction(()=>(window as unknown as AutoFixture).reads.length===2)
  await shot(1)
  const quiet=[await active.count(),await local.count(),await empty.count()]
  const wide=await create.allInnerTexts()
  await page.setViewportSize({width:390,height:780})
  await page.emulateMedia({colorScheme:"dark"})
  await page.waitForFunction(()=>document.documentElement.dataset.themeVariant==="dark")
  await project.focus()
  await shot(2)
  const narrow=await create.allInnerTexts()
  const narrowFits=await fits()
  await page.evaluate(()=>(window as unknown as AutoFixture).refuse())
  await retry.waitFor()
  await retry.focus()
  await shot(3)
  const failed={named:[await north.count(),await south.count()],empty:await empty.isVisible()}
  await page.keyboard.press("Enter")
  await board.getByText("Daily review",{exact:true}).waitFor()
  await retry.waitFor({state:"detached"})
  await empty.waitFor()
  await shot(4)
  const recovered=await create.allInnerTexts()
  await page.setViewportSize({width:1848,height:920})
  await page.emulateMedia({colorScheme:"light"})
  await page.waitForFunction(()=>document.documentElement.dataset.themeVariant==="light")
  await shot(5)
  const result=await page.evaluate(()=>{
    const {reads,unexpected}=window as unknown as AutoFixture
    return {reads,unexpected}
  })
  t.diagnostic(JSON.stringify({quiet,wide,narrow,narrowFits,failed,recovered,...result}))
  assert.deepEqual(errors,[])
  assert.deepEqual(result,{reads:["North:/North","South:/South","South:/South"],unexpected:[]})
  assert.deepEqual({quiet,wide:wide.length,narrow:narrow.length,narrowFits,failed,recovered:recovered.length},
    {quiet:[0,0,0],wide:1,narrow:1,narrowFits:true,failed:{named:[0,1],empty:false},recovered:1})
})
