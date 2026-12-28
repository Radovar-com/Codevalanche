import test from "node:test"
import assert from "node:assert/strict"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("an automation's end off screen reaches the desktop notifications", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/codevalanche/session/codevalancheSessionStore": `
        exports.subscribeToCodevalancheSessionScope=()=>()=>{}
        exports.getCodevalancheSessionSnapshot=()=>({authorized:true,sessionGeneration:1,session:{tenantId:'tenant',userId:'owner'}})`,
      "app/studio/_components/useCodevalancheRunningWork": `
        const readers=new Set()
        window.answer=items=>{for(const read of readers)read(items)}
        exports.subscribeCodevalancheRunningWorkAnswers=read=>{readers.add(read);return()=>readers.delete(read)}
        exports.useCodevalancheRunningWork=()=>({items:[]})`,
      "app/studio/_components/useCodevalancheDesktopPowerActivity": "exports.useCodevalancheRunningWorkPowerClaims=()=>{}",
      "lib/client-runtime/studioRequest": `
        const ends={run_automation_ok:'finished',run_automation_bad:'failed',run_automation_stopped:'cancelled',
          run_automation_routine:'failed',run_automation_alive:'running_external_agent'}
        const ledger=Object.keys(ends).map(id=>({runId:'a:'+id,agentRunId:id,automationId:id.endsWith('routine')?'atm_mission_1':'atm_1',
          startedAt:'2026-12-01T10:00:00Z',outcome:'success',triggerFired:'schedule',mode:'local',findings:[],changedPaths:[]}))
        exports.studioRequest=async url=>({ok:true,status:200,body:url.includes('/automations/runs')
          ?{ok:true,runs:ledger,occurrences:[]}:{ok:true,state:{status:ends[url.split('/').at(-1)]}}})`,
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {flushSync} from "react-dom"
      import {CodevalancheStudioRunningWorkNotice} from "@/app/studio/_components/CodevalancheStudioRunningWorkNotice"
      const sent=window.sent=[]
      window.codevalancheDesktop={notifications:{publish:async input=>{sent.push(input);return {ok:true}}}}
      // The project has no Coordinator: nothing of its own to announce.
      window.fetch=async()=>new Response(JSON.stringify({ok:true,view:{coordinatorConversationId:"",threads:[]}}),{status:200})
      flushSync(()=>createRoot(document.getElementById("root")).render(<CodevalancheStudioRunningWorkNotice/>))
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { origin: "https://background-run.test" })
  page.setDefaultTimeout(5000)
  const row = (runId: string) => ({
    runId, workspaceId: "w", workspaceRoot: "/w", conversationId: "c:" + runId, liveness: "live", needsAttention: null, attentionId: null,
    cancelRequested: false, childCount: 0, activeChildCount: 0,
  })
  const answer = (...rows: unknown[]) => page.evaluate(items => Reflect.get(window, "answer")(items), rows)
  const sent = () => page.evaluate(() => Reflect.get(window, "sent").map((item: Record<string, string>) =>
    [item.event, item.eventId, item.conversationId, item.approvalId]))
  await page.clock.install()
  await answer(...["ok", "bad", "stopped", "routine", "alive"].map(id => row("run_automation_" + id)), row("chat"))
  await answer()
  await page.waitForFunction(() => Reflect.get(window, "sent").length === 2)
  await page.clock.runFor(600)
  assert.deepEqual((await sent()).sort(), [
    ["failure", "codevalanche-run-failed:run_automation_bad", "c:run_automation_bad", undefined],
    ["finished", "codevalanche-run-completed:run_automation_ok", "c:run_automation_ok", undefined],
  ])
  assert.deepEqual(errors, [])
})
