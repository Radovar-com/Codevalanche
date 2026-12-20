import test from "node:test"
import assert from "node:assert/strict"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("the Studio observer survives a late verdict, refresh, second project and new attempt", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/codevalanche/session/codevalancheSessionStore": `
        exports.subscribeToCodevalancheSessionScope=()=>()=>{}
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
      import {CodevalancheStudioRunningWorkNotice} from "@/app/studio/_components/CodevalancheStudioRunningWorkNotice"
      import {useCodevalancheStudioProjectsNotifications} from "@/app/studio/_components/useCodevalancheStudioProjectsNotifications"
      import {ensureStudioEngineProject} from "@/app/studio/_components/codevalancheStudioEngineState"
      import {queueRunningWorkCompletion} from "@/app/studio/_components/runningWorkCompletions"
      const sent=window.sent=[]
      window.codevalancheDesktop={notifications:{publish:async input=>{sent.push(input);return {ok:true}}}}
      const root=createRoot(document.getElementById("root"))
      function Studio({overview}){
        useCodevalancheStudioProjectsNotifications({workspaceId:"a",coordinatorConversationId:"lead",overview})
        return <CodevalancheStudioRunningWorkNotice/>
      }
      const render=overview=>flushSync(()=>root.render(<Studio overview={overview}/>))
      render(null)
      function project(workspaceId) {
        let image,observed,changed
        ensureStudioEngineProject({workspaceId,conversationId:'lead',scopeKey:'test'},(display,start,update)=>{
          image=display; observed=start; changed=update; return {stop(){}}
        })
        observed()
        return (stage,attempt=1)=>{
          const workers=Array.from({length:10},(_,i)=>({agentId:'a'+i, title:'Private '+i,conversationId:'c'+i,attempt,runId:'r'+i+'-'+attempt,
            status:i===9 && stage!=='ready'?'working':i===2 && attempt===1?'failed':'reported',previous:[]}))
          const overview={coordinatorConversationId:'lead',threads:[],missionResult:{workers,counts:{}},
            ownerQuestions:stage==='ask'?[{requestId:'q',state:'open'}]:[],
            tasks:stage==='ask'?[{conversationId:'c4',attentionItems:[{itemId:'allow',status:'unresolved'}]}]:[]}
          image.overview={phase:'ready',overview,library:null}
          changed()
          if(workspaceId==='a')render(overview)
        }
      }
      window.a=project('a');window.b=project('b')
      window.replay=()=>queueRunningWorkCompletion({workspaceId:'a',workspaceName:'Private',conversationId:'c9',providerTaskId:'r9-1'})
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { origin: "https://work-result.test" })
  page.setDefaultTimeout(5000)
  const events = () => page.evaluate(() => Reflect.get(window, "sent").map((row: Record<string, string>) =>
    [row.workspaceId, row.event, row.conversationId]))
  await page.evaluate(() => {
    const a = Reflect.get(window, "a")
    a("start"); a("ask"); a("ask")
  })
  assert.deepEqual(await events(), [["a","approval","c4"],["a","approval","lead"]])
  await page.evaluate(() => Reflect.get(window,"a")("ready"))
  await page.waitForFunction(() => Reflect.get(window,"sent").length === 3)
  assert.deepEqual((await events())[2], ["a","failure","lead"])
  await page.reload()
  await page.waitForFunction(() => Reflect.get(window,"__ready"))
  await page.evaluate(async () => {
    Reflect.get(window,"a")("ready")
    await Reflect.get(window,"replay")()
  })
  assert.deepEqual(await events(), [])
  await page.evaluate(() => {
    const a = Reflect.get(window,"a"), b = Reflect.get(window,"b")
    b("start"); b("ready"); a("start",2); a("ready",2); a("ready",2)
  })
  await page.waitForFunction(() => Reflect.get(window,"sent").length === 2)
  assert.deepEqual((await events()).sort(), [["a","finished","lead"],["b","failure","lead"]])
  assert.equal(await page.evaluate(() => JSON.stringify(localStorage).includes("Private")), false)
  assert.deepEqual(errors, [])
})
