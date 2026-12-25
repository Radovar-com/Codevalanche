import test from "node:test"
import assert from "node:assert/strict"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("questions and approvals lead across projects, failed tasks stay separate from retries, opening never answers", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "components/ui/icons": CODEVALANCHE_ICON_STUB,
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {AgentActivity} from "@/app/studio/_components/AgentActivity"
      import {studioRequestAnchorId,studioRunDecisionRef} from "@/app/studio/_components/codevalancheStudioRequestAnchor"
      window.fetch=async()=>Response.json({ok:true,settings:{}})
      const projects=[{id:"a", name:"A",coordinatorSummary:{coordinatorConversationId:"leader"}},{id:"b", name:"B"}]
      const live={workspaceId:"a", conversationId:"1", liveness:"live", summary:"Build"}
      const question={...live,workspaceId:"b",needsAttention:"question",attentionId:"rq",summary:"Choose"}
      const running=[live,question,question,{...question,needsAttention:"approval",attentionId:"rq",summary:"Same chat"},
        {...live,conversationId:"2",needsAttention:"approval",summary:"Approve"},
        {...live, workspaceId:"missing",needsAttention:"approval"},{...live,conversationId:"3",cancelRequested:true},
        {...live,conversationId:"4",liveness:"stale"}]
      const failed={conversationId:"5",title:"Failed job",activeAssignment:true,nativeError:{outcome:"failed"}}
      const waiting={...failed,conversationId:"7",title:"Confirm",ownerStatus:{group:"needs_owner",ownerNeed:"accept_or_send_back"}}
      const overview=new Map([["a",{ownerQuestions:[{state:"open",options:["a","b"]}],tasks:[failed,waiting,{...failed,conversationId:"1"},{...failed,conversationId:"6",stale:true}]}]])
      window.opened=[]
      const root=createRoot(document.getElementById("root"))
      const anchor=studioRequestAnchorId(studioRunDecisionRef("question","rq"))
      window.show=(enabled)=>root.render(<>
        <AgentActivity projects={projects} running={enabled?running:[]} overview={enabled?overview:new Map()} approvals={new Map()} onOpen={row=>window.opened.push(row)}/>
        <div data-codevalanche-chat-workspace="a" data-codevalanche-chat-conversation="1"><div id={anchor}>Wrong</div></div>
        <div data-codevalanche-chat-workspace="b" data-codevalanche-chat-conversation="1"><div id={anchor}>Correct</div></div>
      </>)
      window.show(true)
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { viewport: {width:390,height:720} })
  page.setDefaultTimeout(4000)
  const trigger = page.getByTestId("agent-activity")
  await trigger.click()
  const rows = page.getByTestId("agent-activity-row")
  await rows.first().waitFor()
  assert.deepEqual(await rows.evaluateAll(items=>items.map(item=>item.dataset.status)), ["question","approval","approval","owner","owner","failed","working","stopping","stale"])
  await rows.first().click()
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"opened").map((row:{workspaceId:string,conversationId:string})=>[row.workspaceId,row.conversationId])),[["b","1"]])
  await page.waitForFunction(()=>document.activeElement?.textContent==="Correct")
  await trigger.click()
  await rows.nth(1).click()
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"opened").map((row:{ref:string})=>row.ref)),
    ["run-decision:question:rq","run-decision:approval:rq"])
  await page.evaluate(()=>Reflect.get(window,"show")(false))
  await trigger.waitFor({state:"detached"})
  assert.deepEqual(errors,[])
})

test("the result links to its coordinator and shows the failed worker, refusal and stopped attempts together", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "components/ui/icons": CODEVALANCHE_ICON_STUB,
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {AgentActivity} from "@/app/studio/_components/AgentActivity"
      import {codevalancheStudioDecisionsCountOverview as project} from "@/app/studio/_components/codevalancheStudioDecisionsModel"
      window.fetch=async()=>Response.json({ok:true,settings:{}})
      const root=createRoot(document.getElementById("root"))
      const workers=Array.from({length:10},(_,i)=>({agentId:'a'+i, title:'Review '+i,conversationId:'c'+i,attempt:2,runId:'r'+i,
        status:i===3?'failed':i===1?'stopped':'reported'}))
      const view={coordinatorConversationId:"lead",threads:[],missionResult:{workers,counts:{failed:1,reported:8,stopped:1}},
        ownerDecisions:{open:0,items:[{decisionId:'no',destination:{runId:'r1',agentId:'a1',conversationId:'c1'},state:'resolved',outcome:{action:'denied'}}]}}
      import {ensureStudioEngineRun, ensureStudioEngineSubagents, notifyStudioEngineRun} from "@/app/studio/_components/codevalancheStudioEngineState"
      const run=ensureStudioEngineRun("r8")
      run.workspaceId="p"
      window.child=status=>{
        ensureStudioEngineSubagents(run).summaries.value=[{childId:"nested",status}]
        notifyStudioEngineRun(run)
      }
      window.draw=busy=>root.render(<AgentActivity projects={[{id:'p',name:'Project',coordinatorSummary:{coordinatorConversationId:'lead'}}]}
        running={busy?[{workspaceId:'p',conversationId:'c8',liveness:'live',summary:'Writing'}]:[]}
        overview={new Map([['p',project(view)]])} approvals={new Map()} onOpen={row=>window.selected=[row.workspaceId,row.conversationId]}/>)
      window.draw(true)
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { viewport: {width:390,height:720} })
  page.setDefaultTimeout(4000)
  await page.getByTestId("agent-activity").click()
  const rows = page.getByTestId("agent-activity-row")
  await rows.first().waitFor()
  assert.deepEqual(await rows.evaluateAll(items=>items.map(item=>item.dataset.status)), ["working"])
  await page.evaluate(()=>Reflect.get(window,"draw")(false))
  const result = page.locator('[data-status="result"]')
  const label = await result.innerText()
  for (const part of ["Review 3", "8 done", "1 failed", "1 stopped", "Denied"]) assert.ok(label.includes(part), label)
  assert.equal(await rows.count(), 1)
  await result.click()
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window, "selected")), ["p", "lead"])
  await page.evaluate(()=>{
    Reflect.get(window,"child")("working")
    Reflect.get(window,"draw")(false)
  })
  await page.getByTestId("agent-activity").waitFor({state:"detached"})
  await page.evaluate(()=>Reflect.get(window,"child")("failed"))
  await page.getByTestId("agent-activity").click()
  const changed = await result.innerText()
  assert.ok(changed.includes("7 done") && changed.includes("2 failed"), changed)
  assert.deepEqual(errors, [])
})

test("a link to the Coordinator's second question, followed before the project is read, opens the list at that question", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "components/ui/icons": CODEVALANCHE_ICON_STUB,
      "app/studio/_components/useCodevalancheRunningWork": "const none={items:[]};exports.refreshCodevalancheRunningWork=async()=>{};exports.useCodevalancheRunningWork=()=>none;",
      "app/studio/_components/useCodevalancheStudioProjectsAttention": "const found={};exports.useCodevalancheStudioProjectsAttention=()=>found;exports.useCodevalancheStudioProjectsAttentionDiscovery=()=>({discovery:found,unavailable:false,retrying:false});",
      "app/studio/_components/useCodevalancheStudioProjectsViews": "exports.useCodevalancheStudioProjectsOverviewVersion=()=>0;exports.useCodevalancheStudioProjectsViews=()=>({snapshot:window.snapshot,refresh(){}});",
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {AgentActivity} from "@/app/studio/_components/AgentActivity"
      import {followCodevalancheStudioRequestLink} from "@/app/studio/_components/codevalancheStudioRequestAnchor"
      window.fetch=async()=>Response.json({ok:true,settings:{},conversations:[],openActions:[]})
      const ask=(requestId,question)=>({requestId,question,state:"open",recommended:0,atMs:1,options:[{label:"Yes",consequence:"It starts."},{label:"No",consequence:"It waits."}]})
      const overview={coordinatorConversationId:"leader",tasks:[],ownerQuestions:[ask("q1","Which bank?"),ask("q2","Which color?")],
        checkRequests:[{id:"chk1",command:"npm test",cwd:null}]}
      window.snapshot={phase:"ready",overview}
      window.opened=[]
      window.follow=ref=>followCodevalancheStudioRequestLink("/studio?workspaceId=a&conversationId=leader#projects-native-request-"+encodeURIComponent(ref))
      const projects=[{id:"a",name:"A",coordinatorSummary:{coordinatorConversationId:"leader"}}]
      const root=createRoot(document.getElementById("root"))
      window.show=known=>root.render(<AgentActivity projects={projects} running={[]} overview={known?new Map([["a",overview]]):new Map()} approvals={new Map()} onOpen={row=>window.opened.push([row.conversationId,row.ref??null])}/>)
      window.show(false)
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { viewport: { width: 700, height: 720 } })
  page.setDefaultTimeout(4000)
  const focused = (text: string) => page.waitForFunction(text => document.activeElement?.getAttribute("data-testid") === "decision-request-title" && document.activeElement.textContent?.includes(text), text)
  await page.evaluate(() => Reflect.get(window, "follow")("run-decision:question:q2"))
  assert.equal(await page.getByTestId("agent-activity-panel").count(), 0)
  await page.evaluate(() => Reflect.get(window, "show")(true))
  await focused("Which color?")
  assert.equal(await page.getByTestId("decision-card-of").innerText(), "2 of 2")
  // A command to approve has its card there too; the list was open already.
  await page.evaluate(() => Reflect.get(window, "follow")("run-decision:approval:chk1"))
  await page.waitForFunction(() => !!document.activeElement?.closest('[data-run-decision-ref="run-decision:approval:chk1"]'))
  // From the card back to the conversation, without leading here again.
  await page.getByTestId("decision-card-title").click()
  assert.deepEqual(await page.evaluate(() => Reflect.get(window, "opened")), [["leader", null]])
  assert.equal(await page.getByTestId("agent-activity-panel").count(), 0)
  assert.deepEqual(errors, [])
})
