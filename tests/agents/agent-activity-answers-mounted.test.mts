import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"

test("four agents waiting in four projects are answered from the list, with no project switch", async t => {
  // Real project bar, running-work feed, run reads and answer sends; only the desktop server is stood in for.
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec: {
      "lucide-react": CODEVALANCHE_ICON_STUB,
      "next/navigation": "const router={push:href=>window.lab.nav.push(href)};exports.useRouter=()=>router;",
      "mermaid": "exports.__esModule=true;exports.default={};",
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheAppIconBadge": "exports.useCodevalancheUnreadConversationItems=()=>[];",
      "app/studio/_components/CodevalancheWindowControls": "exports.useCodevalancheWindowControlsModel=()=>null;",
      "app/studio/_components/CodevalancheStudioProjectIcon": "exports.CodevalancheStudioProjectIcon=()=>null;",
      "app/studio/_components/CodevalancheStudioProjectTabCard": "exports.CodevalancheStudioProjectTabCard=()=>null;",
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioProjectTabBar} from "@/app/studio/_components/CodevalancheStudioProjectTabBar"
      import {writeCodevalancheStudioNewBarEnabled} from "@/app/studio/_components/codevalancheStudioProjectTabsStore"
      import {refreshCodevalancheRunningWork} from "@/app/studio/_components/useCodevalancheRunningWork"
      import {windowRunState as replayCodevalancheAgentRunState} from "@/tests/_helpers/windowRunStates"
      if(!crypto.randomUUID)crypto.randomUUID=()=>"00000000-0000-4000-8000-"+Math.random().toString(16).slice(2,14).padEnd(12,"0")
      document.body.prepend(Object.assign(document.createElement("div"),{id:"codevalanche-studio-top-bar-slot"}))
      writeCodevalancheStudioNewBarEnabled(true)
      const ts="2026-12-22T07:00:00.000Z"
      const projects=["a","b","c","d","idle"].map(id=>({id,name:"Project "+id,tenantId:"lab",ownerId:"guest",rootDir:"C:/lab/"+id,createdAt:ts,updatedAt:ts}))
      // The project on screen: only an update its Coordinator may not have got.
      projects.at(-1).coordinatorSummary={coordinatorConversationId:"leader"}
      const ask=(prompt,options)=>["user_question.requested",{requestId:"rq",toolCallId:"tc",providerId:"external-agent",expiresAt:"2099-01-01T00:00:00.000Z",
        questions:[{id:"q",prompt,multiSelect:false,allowOther:!options.length,options:options.map(label=>({id:label.toLowerCase(),label}))}]}]
      const approval=command=>["approval.requested",{approvalId:"ap",scope:"terminal.exec",nativeRequest:{commandPreview:command}}]
      const requests={a:approval("npm test"),b:approval("git push"),c:ask("Which color?",["Red","Blue"]),d:ask("What should the page be called?",[])}
      const runs=Object.entries(requests).map(([workspaceId,[kind,payload]])=>{
        const runId="run_"+workspaceId, question=kind.startsWith("user")
        const events=[["run.started",{prompt:"Go",permissionSnapshot:[],workspace:{id:workspaceId,conversationId:"chat"}}],[kind,payload]].map(([kind,payload],i)=>({id:runId+i,runId,seq:i+1,ts,payloadV:1,kind,payload}))
        return {events,row:{workspaceId,conversationId:"chat",runId,summary:"Task "+workspaceId,status:question?"waiting_user":"waiting_approval",liveness:"live",
          needsAttention:question?"question":"approval",attentionId:question?"rq":"ap",cancelRequested:false,activeChildCount:0,childCount:0,lastSeq:2,origin:"conversation",lastTs:ts}}
      })
      const lab=window.lab={posts:[],nav:[],refresh:refreshCodevalancheRunningWork}
      window.fetch=async(url,init={})=>{
        const path=new URL(url,location.href).pathname
        if(path.endsWith("/agent/running"))return Response.json({ok:true,runs:runs.filter(r=>!r.done).map(r=>r.row),serverNowMs:Date.now()})
        if(path.endsWith("/idle/projects/owner-cards"))return Response.json({ok:true,cards:lab.told?[]:[{id:7,kind:"delivery_unconfirmed",eventCount:1,createdAtMs:Date.parse(ts)}]})
        if(path.endsWith("/idle/projects/owner-cards/7/retry")){lab.told=(lab.told??0)+1;return Response.json({ok:true,card:{id:7,kind:"delivery_unconfirmed",eventCount:1,createdAtMs:Date.parse(ts)}})}
        if(path.endsWith("/conversations"))return Response.json({ok:true,conversations:[{id:"chat",title:"Chat "+path.split("/").at(-2)}]})
        const run=runs.find(r=>path.includes("/"+r.row.runId+"/")||path.endsWith("/"+r.row.runId))
        if(run&&init.method==="POST"){
          lab.posts.push([run.row.workspaceId,path.split("/").at(-1),JSON.parse(init.body)])
          run.done=true
          return Response.json({ok:true,runId:run.row.runId,state:{runId:run.row.runId,status:"running"}})
        }
        if(run)return Response.json({ok:true,runId:run.row.runId,events:run.events,state:replayCodevalancheAgentRunState(run.events)})
        return Response.json({ok:true,settings:{},items:[],requests:[],openActions:[]})
      }
      createRoot(document.getElementById("root")).render(<CodevalancheStudioProjectTabBar identityKey="demo" workspaces={projects} selectedWorkspaceId="idle"
        selectedConversationId="start" sidebarCollapsed={false} onToggleSidebar={()=>{}} onNavigateWorkspace={item=>lab.nav.push(item.workspaceId)}/>)
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { viewport: { width: 1180, height: 900 }, initialCss: await motionRegressionCss() })
  page.setDefaultTimeout(6000)
  const trigger = page.getByTestId("agent-activity")
  await trigger.click()
  const project = (id: string) => page.locator(`[data-testid="agent-activity-project"][data-workspace-id="${id}"]`)
  const state = () => page.evaluate(() => (window as any).lab)
  for (const id of ["a", "b", "c", "d"]) await project(id).getByTestId("decision-card").waitFor()
  await project("idle").getByTestId("owner-wake-card").waitFor()
  assert.equal(await project("c").getByTestId("decision-card-title").innerText(), "Chat c", "a card is named by its conversation")
  assert.equal(await page.getByTestId("agent-activity-row").count(), 0, "a request with its card has no second row")

  await project("a").getByTestId("playlist-approval-allow-once").click()
  // Taken back before it leaves: nothing is sent, the same card returns.
  await project("a").getByTestId("decision-undo").click()
  await project("a").getByTestId("playlist-approval-allow-once").click()
  await project("b").getByTestId("playlist-approval-deny-once").click()
  await project("c").getByRole("radio", { name: "Blue" }).click()
  await project("c").getByTestId("provider-question-continue").click()
  await project("d").getByTestId("provider-question-other").fill("Home")
  await project("d").getByTestId("provider-question-other").press("Enter")
  assert.deepEqual((await state()).posts, [])
  assert.equal((await state()).told, undefined, "opening the list tells the Coordinator nothing again")
  await project("idle").getByTestId("owner-wake-retry").click()
  await page.waitForFunction(() => (window as any).lab.posts.length === 4, undefined, { timeout: 12_000 })
  await page.waitForFunction(() => (window as any).lab.told)
  const { posts, nav, told } = await state()
  assert.equal(told, 1, "the owner's press tells it once")
  const sent = Object.fromEntries(posts.map(([id, route, body]: any) => [id, [route, body]]))
  assert.equal(sent.a[1].grant, "auto")
  assert.equal(sent.b[1].grant, "deny")
  assert.deepEqual(sent.c[1].answers.q.selectedOptionIds, ["blue"])
  assert.equal(sent.d[1].answers.q.freeText, "Home")
  assert.deepEqual(nav, [], "answering four agents never leaves the project on screen")
  // The receipts stay a moment, then nothing waits and the list goes away by itself.
  await trigger.waitFor({ state: "detached", timeout: 12_000 })
  assert.deepEqual(errors, [])
})
