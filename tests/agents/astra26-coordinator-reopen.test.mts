import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

type ReopenFixture = typeof window & {
  attempts: {workspaceId:string; assignmentId:string; taskAction:string; requestId:string}[]
  answer(ok:boolean):void
  refreshed:number
}

test("a failed agent keeps its Reopen control and reports a missing confirmation separately", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec: {
      "next/link": "exports.__esModule=true;exports.default='a'",
      "next/navigation": "exports.useRouter=()=>({push(){},refresh(){}})",
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/codevalancheStudioProjectsSettingsModel":
        "exports.requestCodevalancheStudioProjectsAction=(workspaceId, action)=>window.requestReopen(workspaceId, action)",
    },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioCoordinatorContext as Context } from "@/app/studio/_components/codevalancheStudioCoordinatorContext"
      import { CodevalancheStudioCoordinatorEventRow as Row } from "@/app/studio/_components/CodevalancheStudioCoordinatorEventRow"
      window.attempts = []
      window.refreshed = 0
      window.fetch = async url => {
        if (String(url).endsWith("/api/codevalanche-desktop/settings")) return Response.json({})
        throw Error("Unexpected request " + url)
      }
      window.requestReopen = (workspaceId, action) => new Promise((resolve,reject) => {
        window.attempts.push({workspaceId, ...action})
        window.answer = ok => ok ? resolve({ok:true}) : reject(Error("Response unavailable"))
      })
      const task = {assignmentId:"a1", assignmentRevision:7, title:"Release notes", conversationId:"agent1",
        state:"failed",activeAssignment:true,stale:false,started:null,updatedAt:null,attentionItems:[],after:[],
        nativeError:{outcome:"failed",reason:"Git could not make this agent's copy"}}
      const event = {key:"agentFailed",agentConversationId:task.conversationId,agentTitle:task.title}
      const surface = {workspaceId:"w",conversationId:"coord",overview:{tasks:[task],threads:[]},
        refresh(){window.refreshed++},openThread(){}}
      createRoot(document.getElementById("root")).render(<Context.Provider value={surface}>
        <main className="p-6"><Row event={event} createdAt="2026-12-01T10:00:00Z"/></main>
      </Context.Provider>)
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
  const requests = () => page.evaluate(() => (window as ReopenFixture).attempts)
  const finish = async (ok:boolean) => {
    await page.evaluate(ok => (window as ReopenFixture).answer(ok),ok)
    await page.waitForFunction(() => !document.querySelector('[data-testid="coordinator-event-retry"]')?.hasAttribute("aria-busy"))
  }
  await button.focus()
  const initial = await button.innerText()
  if (shotsFolder) await page.screenshot({path:shotsFolder+"/coordinator-reopen-1.png",animations:"disabled"})
  await button.press("Enter")
  await page.waitForFunction(() => (window as ReopenFixture).attempts.length===1)
  await page.keyboard.press("Enter")
  assert.equal((await requests()).length,1)
  assert.equal(await button.getAttribute("aria-busy"),"true")
  if (shotsFolder) await page.screenshot({path:shotsFolder+"/coordinator-reopen-2.png",animations:"disabled"})
  await finish(false)
  const failed = {button:await button.innerText(), messages:await line.getByRole("alert").allTextContents()}
  if (shotsFolder) await page.screenshot({path:shotsFolder+"/coordinator-reopen-3.png",animations:"disabled"})
  assert.equal(await button.evaluate(b => b===document.activeElement),true)
  assert.equal(await line.evaluate(n => n.scrollWidth <= n.clientWidth+1),true)
  await page.keyboard.press("Enter")
  await page.waitForFunction(() => (window as ReopenFixture).attempts.length===2)
  await finish(true)
  const calls = await requests()
  assert.deepEqual(calls.map(c=>[c.workspaceId,c.assignmentId,c.taskAction]),[["w","a1","reopen"],["w","a1","reopen"]])
  assert.ok(calls[0]!.requestId)
  assert.equal(calls[0]!.requestId,calls[1]!.requestId)
  assert.equal(await page.evaluate(() => (window as ReopenFixture).refreshed),1)
  assert.equal(await line.getByRole("alert").count(),0)
  assert.deepEqual(errors,[])
  assert.deepEqual({initial,failed},{initial:"Reopen",failed:{button:"Reopen",messages:["Result not confirmed"]}})
})
