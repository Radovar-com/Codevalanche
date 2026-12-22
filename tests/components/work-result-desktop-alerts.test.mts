import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { codevalancheTauriInternalsStub } from "../../desktop/src-tauri/tests/tauri_internals_stub.mjs"
import { isCodevalancheDesktopHostNotificationPublishRequest as valid } from "../../lib/desktop/host-contract/codevalancheDesktopHostAppShellSchemas.ts"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

import { missionWorkResult } from "../../app/studio/_components/runningWorkResult.ts"
import { nextCodevalancheProjectsNotifications, CODEVALANCHE_PROJECTS_NOTIFICATION_START } from "../../app/studio/_components/codevalancheStudioProjectsNotificationsModel.ts"
import type { ProjectsOverviewView } from "../../lib/projects/codevalancheProjectsView.ts"

test("a pending request beats a terminal worker image, successive approvals on one run are distinct", () => {
  const overview = {
    coordinatorConversationId: "lead", threads: [], tasks: [],
    missionResult: { counts: {}, workers: [
      { agentId: "a1", conversationId: "c1", runId: "r1", attempt: 1, title: "Worker", status: "reported" },
    ] },
  } as unknown as ProjectsOverviewView
  let state = CODEVALANCHE_PROJECTS_NOTIFICATION_START
  function notify() {
    const next = nextCodevalancheProjectsNotifications({ workspaceId: "p", coordinatorConversationId: "lead", overview, state })
    state = next.state
    return next.send.map(item => item.approvalId)
  }
  assert.deepEqual(notify(), [])
  const issue = (approvalId: string) => {
    overview.tasks = [{ activeAssignment: true, conversationId: "c1", attentionItems: [{
      status: "unresolved", itemId: "missions:a1:r1", conversationId: "c1", request: { kind: "approval", approvalId, runId: "r1" },
    }] }] as ProjectsOverviewView["tasks"]
  }
  issue("ap_1")
  assert.equal(missionWorkResult(overview), null)
  assert.deepEqual(notify(), ["ap_1"])
  issue("ap_2")
  assert.deepEqual(notify(), ["ap_2"])
  assert.deepEqual(notify(), [])
  issue("ap_3")
  assert.deepEqual(notify(), []) // existing limit of two unseen requests
  overview.tasks![0]!.stale = true
  assert.equal(missionWorkResult(overview)?.done, 1)
})

// Execute the shipped preload. Stop at Tauri IPC: no OS notification is issued.
const preload = readFileSync(new URL("../../desktop/src-tauri/src/desktop-host-bridge.js", import.meta.url), "utf8")
  .replaceAll("__PLATFORM__", "windows").replaceAll("__RENDERER_DRAWS_CONTROLS__", "true")
  .replaceAll("__MOBILE_BRIDGE_AVAILABLE__", "false").replaceAll("__STRIP_HEIGHT__", "36")

test("ten workers, two approvals and one delayed verdict through desktop IPC and Activity", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "components/ui/icons": CODEVALANCHE_ICON_STUB,
      "lib/codevalanche/session/codevalancheSessionStore": `
        exports.subscribeToCodevalancheSession=exports.subscribeToCodevalancheSessionScope=()=>()=>{}
        exports.getCodevalancheSessionSnapshot=()=>({authorized:true,sessionGeneration:1,session:{tenantId:'tenant',userId:'owner'}})`,
      "app/studio/_components/useCodevalancheRunningWork": `
        exports.subscribeCodevalancheRunningWorkAnswers=()=>()=>{}
        exports.useCodevalancheRunningWork=()=>({items:[]})`,
      "app/studio/_components/useCodevalancheDesktopPowerActivity": "exports.useCodevalancheRunningWorkPowerClaims=()=>{}",
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {flushSync} from "react-dom"
      import {AgentActivity} from "@/app/studio/_components/AgentActivity"
      import {buildStudioConversationHref} from "@/app/studio/_components/codevalancheStudioConversationData"
      import {codevalancheStudioDecisionsCountOverview as project} from "@/app/studio/_components/codevalancheStudioDecisionsModel"
      import {CodevalancheStudioRunningWorkNotice} from "@/app/studio/_components/CodevalancheStudioRunningWorkNotice"
      import {useCodevalancheStudioProjectsNotifications} from "@/app/studio/_components/useCodevalancheStudioProjectsNotifications"
      import {ensureStudioEngineProject} from "@/app/studio/_components/codevalancheStudioEngineState"
      import {queueRunningWorkCompletion,notifyRunningWorkFailure} from "@/app/studio/_components/runningWorkCompletions"
      window.fetch=async()=>Response.json({ok:true,settings:{}})
      const root=createRoot(document.getElementById("root"))
      const workspaceId="ws:one", workspaceName="Private project", coordinatorConversationId="lead:one"
      const projects=[{id:workspaceId,name:workspaceName,coordinatorSummary:{coordinatorConversationId}}]
      const open=({workspaceId,conversationId})=>window.selected=buildStudioConversationHref(workspaceId,conversationId)
      function Coordinator({overview}){
        useCodevalancheStudioProjectsNotifications({workspaceId,workspaceName,coordinatorConversationId,overview})
        return null
      }
      let display,start,update
      ensureStudioEngineProject({workspaceId,conversationId:coordinatorConversationId,scopeKey:"test"},(image,observe,change)=>{
        display=image;start=observe;update=change;return {stop(){}}
      })
      start()
      window.show=(completed,requests=[],mounted=true)=>{
        const workers=Array.from({length:10},(_,i)=>({agentId:'a'+i,title:'Private worker '+i,conversationId:'c'+i,
          attempt:1,runId:'r'+i,status:i>=completed?'working':i===2?'failed':'reported',previous:[]}))
        const tasks=requests.map(([i,id])=>({conversationId:'c'+i,activeAssignment:true,stale:false,
          attentionItems:[{itemId:'missions:a'+i+':r'+i,conversationId:'c'+i,status:'unresolved',
            request:{kind:'approval',runId:'r'+i,approvalId:id,command:'Private command',cwd:'Private path'}}]}))
        const running=requests.map(([i,id])=>({workspaceId,conversationId:'c'+i,liveness:'live',runId:'r'+i,
          needsAttention:'approval',attentionId:id,summary:'Private command'}))
        const overview={coordinatorConversationId,tasks,threads:[],missionResult:{workers,counts:{working:10-completed},
          conclusion:{text:'Private report'}}}
        display.overview={phase:'ready',overview,library:null}
        update()
        flushSync(()=>root.render(<><CodevalancheStudioRunningWorkNotice/>{mounted&&<Coordinator overview={overview}/>}
          <AgentActivity projects={projects} running={running} overview={new Map([[workspaceId,project(overview)]])}
            approvals={new Map()} onOpen={open}/></>))
      }
      window.finish=i=>(i===2?notifyRunningWorkFailure:queueRunningWorkCompletion)({
        workspaceId,workspaceName,conversationId:'c'+i,providerTaskId:'r'+i})
      window.__ready=true
    `,
  })
  const setup = `
    window.calls=[]
    Object.assign(window,(${String(codevalancheTauriInternalsStub)})({
      invoke:async(command,{request})=>{
        window.calls.push({command,request})
        const href="/studio?workspaceId="+encodeURIComponent(request.workspaceId)+"&conversationId="+encodeURIComponent(request.conversationId)
        return {ok:true,delivered:false,deduplicated:false,muted:true,playSound:false,href}
      }
    }))
    ${preload}
  `
  const { page, errors } = await openCodevalancheChromiumBundle(t, setup + script,
    { origin: "https://desktop-alerts.test", fakeClock: true })
  page.setDefaultTimeout(5000)
  const calls = () => page.evaluate(() => Reflect.get(window,"calls") as {command:string;request:Record<string,string>}[])
  await page.evaluate(async () => {
    const show = Reflect.get(window,"show")
    show(0)
    show(0, [[3,"ap_1"]], false)
    show(0, [[3,"ap_1"],[6,"ap_2"]])
  })
  for (const [index, conversation] of ["c3", "c6"].entries()) {
    await page.getByTestId("agent-activity").click()
    await page.locator('[data-status="approval"]').nth(index).click()
    assert.equal(await page.evaluate(()=>Reflect.get(window,"selected")),
      "/studio?workspaceId=ws%3Aone&conversationId=" + conversation)
  }
  await page.evaluate(async () => {
    const show = Reflect.get(window,"show")
    for(let i=0;i<9;i++){
      show(i+1)
      await Reflect.get(window,"finish")(i)
    }
  })
  await page.clock.fastForward(60_000)
  const waiting = await calls()
  t.diagnostic(JSON.stringify({beforeLast:waiting.map(({request})=>[request.event,request.conversationId,request.approvalId])}))
  assert.deepEqual(waiting.map(({request})=>[request.event,request.conversationId,request.approvalId]),
    [["approval","c3","ap_1"],["approval","c6","ap_2"]])
  await page.evaluate(async () => {
    Reflect.get(window,"show")(10)
    await Reflect.get(window,"finish")(9)
  })
  await page.waitForFunction(()=>Reflect.get(window,"calls").length>=3)
  const sent=await calls()
  for (const {command,request} of sent) {
    assert.equal(command,"notifications_publish")
    assert.equal(valid(request),true)
    assert.equal(request.workspaceName,"")
    assert.equal(request.workspaceId,"ws:one")
  }
  assert.equal(JSON.stringify(sent).includes("Private"),false)
  assert.deepEqual(sent.map(({request})=>[request.event,request.conversationId]),
    [["approval","c3"],["approval","c6"],["failure","lead:one"]])
  assert.deepEqual(sent.slice(0,2).map(({request})=>request.eventId),["codevalanche-approval:ap_1","codevalanche-approval:ap_2"])
  await page.getByTestId("agent-activity").click()
  const result=page.locator('[data-status="result"]')
  const label=await result.innerText()
  assert.match(label,/9 done/)
  assert.match(label,/1 failed/)
  await result.click()
  const href=await page.evaluate(()=>Reflect.get(window,"selected"))
  assert.equal(href,"/studio?workspaceId=ws%3Aone&conversationId=lead%3Aone")
  t.diagnostic(JSON.stringify({final:sent[2]!.request.event,activity:href}))
  await page.evaluate(async()=>{
    window.dispatchEvent(new Event("focus"))
    Reflect.get(window,"show")(10)
    await Reflect.get(window,"finish")(2)
  })
  assert.equal((await calls()).length,3)
  await page.reload()
  await page.waitForFunction(()=>Reflect.get(window,"__ready"))
  await page.evaluate(async()=>{
    Reflect.get(window,"show")(10)
    await Reflect.get(window,"finish")(9)
  })
  assert.deepEqual(await calls(),[])
  assert.deepEqual(errors,[])
})
