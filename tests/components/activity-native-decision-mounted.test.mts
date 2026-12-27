import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ICON_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("Activity focuses the native approval after reconnect and late answers stay in their own conversation", async t => {
  // Real project bar, running-work reader, blocking portal, timeline and answer
  // handlers. The host supplies the Next route transition and a delayed poll.
  // Three live runs reuse the same approval ID. Two also share a chat ID.
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec: {
      "lucide-react": CODEVALANCHE_ICON_STUB,
      "next/navigation": "const router={push:href=>window.navigate(href)};exports.useRouter=()=>router;",
      "mermaid": "exports.__esModule=true;exports.default={};",
    },
    stubsByModule: {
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
      import {refreshCodevalancheRunningWork,readCurrentRunningWorkSnapshot} from "@/app/studio/_components/useCodevalancheRunningWork"
      import {AgentChatBlockingSlotProvider,useAgentChatBlockingSlot} from "@/app/studio/_components/containers/agentChatBlockingSlot"
      import {CodevalancheResponseTimeline} from "@/app/studio/_components/CodevalancheResponseTimeline"
      import {createAgentChatDesktopRunControlActions} from "@/app/studio/_components/containers/agentChatDesktopRunControlActions"
      import {findCodevalancheAgentStudioPendingApproval} from "@/lib/agent/codevalancheAgentStudioPendingApproval"
      document.body.prepend(Object.assign(document.createElement("div"),{id:"codevalanche-studio-top-bar-slot"}))
      writeCodevalancheStudioNewBarEnabled(true)
      const projects=["a","b"].map(id=>({id,name:"Project "+id,tenantId:"lab",ownerId:"guest",rootDir:"C:/lab/"+id,createdAt:"2026-01-01T00:00:00Z",updatedAt:"2026-01-01T00:00:00Z"}))
      const queue=[["a","same",11],["b","same",22],["b","other",33]].map(([workspaceId,conversationId,seq])=>({
        workspaceId,conversationId,runId:"run_"+seq,summary:"Check "+seq,status:"waiting_approval",
        liveness:"live",needsAttention:"approval",attentionId:"shared",attentionRevision:seq,cancelRequested:false,
        activeChildCount:0,childCount:0,lastSeq:seq,origin:"conversation",lastTs:"2026-01-01T00:00:00Z"
      }))
      const lab=window.lab={posts:[],nav:[],release:{},receipts:[],refresh:refreshCodevalancheRunningWork,offline:false,
        status:()=>readCurrentRunningWorkSnapshot().error}
      window.fetch=async (url,init={})=>{
        const path=new URL(url,location.href).pathname
        if(path.endsWith("/agent/running")) return lab.offline ? Response.json({ok:false,error:"offline"},{status:503})
          : Response.json({ok:true,runs:queue.filter(r=>!r.done),serverNowMs:Date.now()})
        if(path.endsWith("/approve")){
          const runId=path.split("/").at(-2), body=JSON.parse(init.body)
          lab.posts.push({runId,method:init.method,body})
          await new Promise(resolve=>lab.release[runId]=resolve)
          queue.find(r=>r.runId===runId).done=true
          await lab.refresh()
          lab.receipts.push(runId)
          return Response.json({ok:true,runId,state:{runId,status:"running"}})
        }
        if (init.method==="POST") throw Error("Unexpected POST "+path)
        return Response.json({ok:true,settings:{},items:[],requests:[]})
      }
      function project(row){
        const {runId,attentionId:approvalId,attentionRevision:seq}=row
        const event={runId,seq,kind:"approval.requested",payload:{approvalId,scope:"terminal.exec",nativeRequest:{commandPreview:"echo check"+seq}}}
        return {runId,status:row.done?"running":"waiting_approval",timeline:[],childActivities:[],messageParts:[],
          pendingApproval:row.done?null:findCodevalancheAgentStudioPendingApproval({pendingApprovalIds:[approvalId],toolCalls:[]},[event])}
      }
      function Pane({row}){
        const {registerSlot}=useAgentChatBlockingSlot()
        const [projection,setProjection]=React.useState(null)
        const current=React.useRef(true)
        React.useEffect(()=>{
          const timer=setTimeout(()=>setProjection(project(row)),120)
          return ()=>{current.current=false;clearTimeout(timer)}
        },[])
        const actions=createAgentChatDesktopRunControlActions({
          input:{selectedWorkspace:projects.find(p=>p.id===row.workspaceId),conversationId:row.conversationId,setError:()=>{throw Error("unexpected refusal")}},
          activeConversationKey:row.workspaceId+":"+row.conversationId,desktopAgentProjection:projection,
          activeStudioRunRegistry:{getController:()=>null,getServerRunId:()=>row.runId},
          captureModelAuthorityTicket:()=>row,isModelAuthorityTicketCurrent:ticket=>current.current && ticket===row,
          desktopAgentRunPollReadRef:{current:{runId:row.runId,read:async()=>({ok:true,projection:project(row)})}},
          setDesktopAgentProjection:setProjection,
        })
        return <section data-codevalanche-chat-workspace={row.workspaceId} data-codevalanche-chat-conversation={row.conversationId}>
          {projection && <CodevalancheResponseTimeline projection={projection} workspaceId={row.workspaceId} conversationId={row.conversationId}
            liveStepsRunId={null} runHistory={[]} showLiveStatus={false} runningElapsedMs={0} isRunningAgent={true}
            onApproveAgentRequest={actions.handleApproveDesktopAgentApproval} onDenyAgentRequest={actions.handleDenyDesktopAgentApproval}/>}
          <div ref={registerSlot}/>
        </section>
      }
      function App(){
        const [target,setTarget]=React.useState(null)
        window.navigate=href=>{
          const query=new URL(href,location.href).searchParams
          const row=queue.find(r=>r.workspaceId===query.get("workspaceId")&&r.conversationId===query.get("conversationId"))
          history.pushState(null,"",href)
          setTarget(row)
        }
        return <>
          <CodevalancheStudioProjectTabBar identityKey="demo" workspaces={projects} selectedWorkspaceId={target?.workspaceId??"b"}
            selectedConversationId={target?.conversationId??"start"} sidebarCollapsed={false} onToggleSidebar={()=>{}}
            onNavigateWorkspace={item=>lab.nav.push([item.workspaceId,item.conversationId])}/>
          {target && <AgentChatBlockingSlotProvider key={target.runId}><Pane row={target}/></AgentChatBlockingSlotProvider>}
        </>
      }
      createRoot(document.getElementById("root")).render(<App/>)
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  page.setDefaultTimeout(6000)
  const trigger = page.getByTestId("agent-activity")
  const card = page.getByTestId("playlist-approval-card")
  const posts = () => page.evaluate(() => (window as any).lab.posts)
  const select = async (seq: number, workspace: string, conversation: string) => {
    await trigger.click()
    await page.getByTestId("agent-activity-row").filter({hasText:"Check "+seq}).click()
    await card.waitFor()
    assert.deepEqual(await page.evaluate(() => (window as any).lab.nav.at(-1)), [workspace,conversation])
    assert.equal(new URL(page.url()).search, "?workspaceId="+workspace+"&conversationId="+conversation)
    assert.match(await card.innerText(), new RegExp("check"+seq))
    await page.waitForFunction(() => !document.querySelector('[role="menu"]'))
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    const focus = await card.evaluate(el => [el.closest("[data-timeline-part-blocking]")?.id,document.activeElement?.id])
    const anchor = "projects-native-request-native-request:run_"+seq+":"+seq
    assert.deepEqual(focus,[anchor,anchor], "Activity must focus the native card that actually rendered")
  }
  const answer = async (choice: "allow"|"deny", count: number) => {
    await page.getByTestId("playlist-approval-"+choice+"-once").dblclick()
    await page.waitForFunction(count => (window as any).lab.posts.length>=count,count)
    assert.equal((await posts()).length,count)
  }
  const release = async (seq: number) => {
    await page.evaluate(seq => (window as any).lab.release["run_"+seq](),seq)
    await page.waitForFunction(seq => (window as any).lab.receipts.includes("run_"+seq),seq)
  }
  await trigger.waitFor()
  await page.evaluate(async () => { const lab=(window as any).lab;lab.offline=true;await lab.refresh() })
  assert.equal(await page.evaluate(()=>(window as any).lab.status()),"offline")
  await page.evaluate(async () => { const lab=(window as any).lab;lab.offline=false;await lab.refresh() })
  assert.equal(await page.evaluate(()=>(window as any).lab.status()),null)
  assert.deepEqual(await posts(),[])
  await page.reload({waitUntil:"domcontentloaded"})
  await trigger.waitFor()
  await select(11,"a","same")
  await select(11,"a","same")
  assert.equal((await posts()).length,0,"navigation alone cannot approve")
  await answer("allow",1)
  await select(22,"b","same")
  await answer("allow",2)
  // The second receipt arrives first. The first is released over a third chat.
  await release(22)
  await card.waitFor({state:"detached"})
  await select(33,"b","other")
  await release(11)
  assert.equal(await page.evaluate(() => document.activeElement?.id),"projects-native-request-native-request:run_33:33")
  await answer("deny",3)
  await release(33)
  await card.waitFor({state:"detached"})
  await trigger.waitFor({state:"detached"})
  assert.deepEqual((await posts()).map(({runId,method,body}:any)=>[runId,method,body.approvalId,body.grant,body.expectedRequestEventRef,body.expectedRequestRevision]),
    [11,22,33].map(seq=>["run_"+seq,"POST","shared",seq===33?"deny":"auto","native-request:run_"+seq+":"+seq,seq]))
  const receipts = await page.evaluate(() => (window as any).lab.receipts)
  assert.deepEqual(receipts,["run_22","run_11","run_33"])
  t.diagnostic(JSON.stringify({posts:await posts(),receipts,navigation:await page.evaluate(() => (window as any).lab.nav)}))
  assert.deepEqual(errors,[])
})
