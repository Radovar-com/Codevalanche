import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

type ReopenFixture = typeof window & {
  attempts: {expectedTaskRevision:number; assignmentId:string; taskAction:string; requestId:string}[]
  answer(reply:"unknown"|"stale"|"success"):void
  nextRevision():void
  refreshed:number
}

test("Reopen distinguishes a stale project refusal from an interrupted response and a late success", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec: {
      "next/link": "exports.__esModule=true;exports.default='a'",
      "next/navigation": "exports.useRouter=()=>({push(){},refresh(){}})",
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
    },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioCoordinatorContext as Context } from "@/app/studio/_components/codevalancheStudioCoordinatorContext"
      import { CodevalancheStudioCoordinatorEventRow as Row } from "@/app/studio/_components/CodevalancheStudioCoordinatorEventRow"
      window.attempts = []
      window.refreshed = 0
      window.fetch = async (url,init) => {
        const path = new URL(url?.url ?? url,location.href).pathname
        if (path === "/api/codevalanche-desktop/settings") return Response.json({})
        if (path !== "/api/codevalanche/workspaces/w/projects" || init?.method!=="POST") throw Error("Unexpected request "+path)
        const action = JSON.parse(init.body)
        window.attempts.push(action)
        return new Promise((resolve,reject) => {
          window.answer = reply => {
            if (reply==="unknown") return reject(Error("Response unavailable"))
            if (reply==="stale") return resolve(Response.json({ok:false,error:"projects_task_revision_stale",message:"raw diagnostic"},{status:409}))
            const lead = "thread_coordinator"
            resolve(Response.json({ok:true,state:{revision:7,controllerTerm:0,operations:{},assignments:{},attentionItems:{},targetSnapshots:{},
              project:{mode:"coordinator",lifecycle:"active",coordinatorThreadId:lead,workspaceIds:["w"]},threads:{
                [lead]:{role:"coordinator",threadId:lead,conversationId:"coord",status:"idle",title:"Coordinator"},
                [action.assignmentId]:{role:"worker",threadId:action.assignmentId,conversationId:"agent1",parentThreadId:lead,status:"pending",title:"Release notes"}}}}))
          }
        })
      }
      const task = {assignmentId:"a1", assignmentRevision:7, title:"Release notes", conversationId:"agent1",
        state:"failed",activeAssignment:true,stale:false,started:null,updatedAt:null,attentionItems:[],after:[],
        nativeError:{outcome:"failed",reason:"Git could not make this agent's copy"}}
      const event = {key:"agentFailed",agentConversationId:task.conversationId,agentTitle:task.title}
      function Fixture(){
        const [revision,setRevision] = React.useState(7)
        window.nextRevision = () => setRevision(8)
        const surface = {workspaceId:"w",conversationId:"coord",overview:{tasks:[{...task, assignmentRevision:revision}],threads:[]},
          refresh(){window.refreshed++},openThread(){}}
        return <Context.Provider value={surface}>
          <main className="p-6" data-revision={revision}><Row event={event} createdAt="2026-12-01T10:00:00Z"/></main>
        </Context.Provider>
      }
      createRoot(document.getElementById("root")).render(<Fixture/>)
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    origin:"https://reopen.test", initialCss:await onboardingBrowserCss(), viewport:{width:520,height:240},
    language:"en", direction:"ltr", theme:"light",
  })
  page.setDefaultTimeout(6000)
  const button = page.getByTestId("coordinator-event-retry")
  const line = page.getByTestId("coordinator-event")
  const send = async (number:number) => {
    await button.press("Enter")
    await page.waitForFunction(count => (window as ReopenFixture).attempts.length===count,number)
    assert.equal(await button.getAttribute("aria-busy"),"true")
  }
  const finish = async (reply:"unknown"|"stale"|"success") => {
    await page.evaluate(reply => (window as ReopenFixture).answer(reply),reply)
    await page.waitForFunction(() => !document.querySelector('[data-testid="coordinator-event-retry"]')?.hasAttribute("aria-busy"))
    assert.equal(await button.innerText(),"Reopen")
  }
  const shot = async (n:number) => {
    if (shotsFolder) await page.screenshot({path:shotsFolder+"/coordinator-refusal-"+n+".png",animations:"disabled"})
  }
  const alert = line.getByRole("alert")
  await send(1)
  await finish("unknown")
  await shot(1)
  assert.equal(await alert.innerText(),"Result not confirmed")
  await send(2)
  await page.keyboard.press("Enter")
  await shot(2)
  assert.equal(await alert.count(),0)
  assert.equal(await page.evaluate(() => (window as ReopenFixture).attempts.length),2)
  await finish("success")
  await shot(3)
  assert.equal(await alert.count(),0)
  await page.evaluate(() => (window as ReopenFixture).nextRevision())
  await page.locator('main[data-revision="8"]').waitFor()
  await send(3)
  await finish("stale")
  await shot(4)
  const {attempts,refreshed} = await page.evaluate(() => {
    const {attempts,refreshed} = window as ReopenFixture
    return {attempts,refreshed}
  })
  assert.equal(refreshed,1)
  assert.deepEqual(attempts.map(c=>[c.assignmentId,c.taskAction,c.expectedTaskRevision]),[["a1","reopen",7],["a1","reopen",7],["a1","reopen",8]])
  assert.ok(attempts[0]!.requestId)
  assert.equal(attempts[0]!.requestId,attempts[1]!.requestId)
  assert.notEqual(attempts[1]!.requestId,attempts[2]!.requestId)
  assert.equal(await button.evaluate(b => b===document.activeElement),true)
  assert.equal(await line.evaluate(n => n.scrollWidth <= n.clientWidth+1),true)
  assert.deepEqual(errors,[])
  assert.equal(await alert.innerText(),"The project changed. Refresh it and try again.")
})
