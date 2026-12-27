import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../../lib/localization/bundles/enStudio.ts"

// One unchanged running-work snapshot. Only an explicit post-decision read can see a new projection.
const build = () => buildCodevalancheChromiumBundle({
  entry: `
    import React from "react"
    import {createRoot} from "react-dom/client"
    import {CodevalancheStudioSidebarDecisions} from "@/app/studio/_components/CodevalancheStudioSidebarDecisions"
    import {useCodevalancheStudioSidebarDecisions} from "@/app/studio/_components/useCodevalancheStudioSidebarDecisions"
    import {createAgentChatDesktopRunControlActions} from "@/app/studio/_components/containers/agentChatDesktopRunControlActions"

    const runId = "run_fixture", workspaceId = "w1", conversationId = "c1"
    const occurrence = { expectedRequestEventRef:"native-request:run_fixture:3", expectedRequestRevision:3 }
    const approval = { approvalId:"approval_1", scope:"terminal.exec", commandPreview:"Fixture", cwd:null, timeoutMs:null, ...occurrence }
    const question = { requestId:"ask_1", toolCallId:"tool", providerId:"fixture", requestedAt:"2026-01-01T00:00:00Z",
      expiresAt:"2099-01-01T00:00:00Z", status:"waiting", answers:null, ...occurrence,
      questions:[{ id:"q", prompt:"Choose", options:[{id:"first", label:"First"}], multiSelect:false, allowOther:true }] }
    const form = {...question, elicitation:{ requestId:"ask_1", harnessId:"codex", serverName:"fixture",
      message:"Choose", mode:"form", fields:[{name:"choice",required:true,type:"string"}] }}
    const project = {id:workspaceId}, conversations = [{id:conversationId,title:"Fixture"}]
    const reads = [], posts = [], published = [], notices = []
    const probe = window.probe = { reads, posts, published, notices }
    const projection = () => ({runId, pendingRemoteApproval:null,
      pendingApproval:probe.ask ? null : approval,
      pendingUserQuestion:probe.ask ? (probe.action === "form" ? form : question) : null})
    window.fetch = async (target,init={}) => {
      const url = new URL(target,location.href)
      if (init.method === "POST") {
        posts.push(url.pathname)
        if (probe.mode === "refused") return Response.json({ok:false,runId,error:"fixture_refusal"})
        throw new DOMException("Late","TimeoutError")
      }
      if (probe.mode === "http" && url.pathname.endsWith("/events")) return Response.json({ok:true,runId},{status:503})
      return Response.json({ok:true,openActions:[],state:{}})
    }
    window.restore = async input => {
      reads.push([input.runId,input.observeOnly === true,input.expectedScope ?? null])
      if (probe.mode === "late" && posts.length) await new Promise(resolve => { window.release = resolve })
      if (probe.mode === "http" && posts.length) {
        const response = await (input.fetchImpl ?? window.fetch)("/api/codevalanche-desktop/agent/runs/run_fixture/events",{method:"GET"})
        if (response.ok || await response.json().then(data=>data.ok,()=>false)) return {ok:true,projection:{runId}}
        return {ok:false,projection:{runId},restoreState:"reconnecting"}
      }
      if (probe.mode === "down" && posts.length) return {ok:false,projection:{runId},restoreState:"reconnecting"}
      return {ok:true,projection:posts.length ? {runId,pendingApproval:null,pendingUserQuestion:null} : projection()}
    }
    const root = createRoot(document.getElementById("root"))
    function Screen(){
      const {view} = useCodevalancheStudioSidebarDecisions({project,rows:conversations,sort:rows=>rows,options:null,active:true})
      return <CodevalancheStudioSidebarDecisions workspaceId={workspaceId} view={view} hrefOf={()=>"#"}
        onOpenConversation={()=>{}} expandGroup={()=>{}} refreshOverview={view.refreshOverview} elsewhere={[]}
        onOpenProject={()=>{}} coordinatorConversationId={null} />
    }
    window.start = async (action,mode,chat) => {
      Object.assign(probe, { action, mode, ask:action === "question" || action === "form" })
      if (!chat) { root.render(<Screen/>); return }
      const actions = createAgentChatDesktopRunControlActions({
        input:{selectedWorkspace:project,conversationId,setError:value=>notices.push(value.key)},
        desktopAgentProjection:projection(), activeConversationKey:"fixture",
        activeStudioRunRegistry:{getServerRunId:()=>runId,getController:()=>null},
        captureModelAuthorityTicket:()=>({}),isModelAuthorityTicketCurrent:()=>probe.current !== false,
        desktopAgentRunPollReadRef:{current:null},setDesktopAgentProjection:value=>published.push(value.runId),
      })
      if (action === "question") return actions.handleSubmitDesktopAgentUserQuestion({q:{selectedOptionIds:["first"]}})
      if (action === "form") return actions.handleAnswerDesktopAgentElicitation({action:"decline"})
      if (action === "deny") return actions.handleDenyDesktopAgentApproval(approval.approvalId,approval.scope)
      return actions.handleApproveDesktopAgentApproval(approval.approvalId,approval.scope,{batched:action === "always"})
    }
    window.__ready = true
  `,
  stubsByModule: {
    "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
    "lib/localization/codevalancheLocalizationRuntime": 'exports.useCodevalancheTextDirection=()=>"ltr"',
    "lib/agent/codevalancheAgentStudioClient": "exports.restoreCodevalancheAgentStudioRun=input=>window.restore(input)",
    "app/studio/_components/useCodevalancheRunningWork": `
      const items=[{runId:"run_fixture",workspaceId:"w1",conversationId:"c1",attentionRevision:3,
        attentionCount:1,liveness:"live",startedAt:null}]
      exports.useCodevalancheRunningWork=()=>{
        items[0].needsAttention=window.probe.ask?"question":"approval"
        items[0].attentionId=window.probe.ask?"ask_1":"approval_1"
        return {items,loaded:true}
      }
      exports.refreshCodevalancheRunningWork=async()=>{}`,
    "app/studio/_components/CodevalancheResponseTimelineProviderQuestionRow": `
      exports.ProviderQuestionRow=p=>require("react").createElement("button",{id:"choose",
        onClick:()=>p.onSubmit({q:{selectedOptionIds:["first"]}})},"Choose")`,
    "app/studio/_components/CodevalancheStudioElicitationCard": `
      exports.CodevalancheStudioElicitationCard=p=>require("react").createElement("button",{id:"choose",
        onClick:()=>p.onAnswer({action:"decline"})},"Decline")`,
  },
})

let script: Promise<string> | undefined
const scope = {workspaceId:"w1",conversationId:"c1"}
const read = ["run_fixture",true,scope]
const path = (action: string) => "/api/codevalanche-desktop/agent/runs/run_fixture/" +
  (action === "question" || action === "form" ? "question" : "approve")

for (const action of ["once","question","form"]) {
  test("a timed out " + action + " forces a scoped read with the same attention revision", async t => {
    const { page, errors } = await openCodevalancheChromiumBundle(t, await (script ??= build()), {fakeClock:true})
    await page.evaluate(action => Reflect.get(window,"start")(action,"answered",false), action)
    await (action === "once" ? page.getByTestId("playlist-approval-allow-once") : page.locator("#choose")).first().click()
    await page.getByTestId("decision-undo").first().waitFor()
    await page.clock.runFor(5001)
    await page.getByTestId("decision-unconfirmed").first().waitFor()
    const result = await page.evaluate(() => Reflect.get(window,"probe"))
    assert.deepEqual(result.posts,[path(action)])
    assert.deepEqual(result.reads,[["run_fixture",false,null],read])
    assert.equal(await page.getByTestId("decision-failed").count(),0)
    assert.equal(await page.getByTestId("decision-done").count(),0)
    assert.equal(await page.getByText(String(CODEVALANCHE_STUDIO_MESSAGES_EN["studio.decisions.failedHint"])).count(),0)
    await page.getByTestId("decision-unconfirmed").first().getByRole("button").click()
    assert.equal(await page.getByTestId("decision-card").count(),0)
    assert.deepEqual(errors,[])
  })
}

test("chat never replaces the visible decision with a failed timeout read", async t => {
  for (const action of ["once","always","deny","question","form"]) {
    const {page,errors} = await openCodevalancheChromiumBundle(t, await (script ??= build()))
    await page.evaluate(action => Reflect.get(window,"start")(action,"down",true),action)
    const result = await page.evaluate(() => Reflect.get(window,"probe"))
    assert.deepEqual(result.posts,[path(action)])
    assert.deepEqual(result.reads,[read])
    assert.deepEqual(result.published,[])
    assert.deepEqual(result.notices,["studio.composer.steer.unconfirmed"])
    assert.deepEqual(errors,[])
  }
})

for (const mode of ["answered","late","http"]) {
  test("chat publishes a checked read only in the same visit: " + mode, async t => {
    const {page,errors} = await openCodevalancheChromiumBundle(t, await (script ??= build()))
    await page.evaluate(mode => {
      Reflect.set(window,"pending",Reflect.get(window,"start")("once",mode,true))
    },mode)
    if (mode === "late") {
      await page.waitForFunction(() => !!Reflect.get(window,"release"))
      await page.evaluate(() => {
        Reflect.get(window,"probe").current = false
        Reflect.get(window,"release")()
      })
    }
    await page.evaluate(() => Reflect.get(window,"pending"))
    const result = await page.evaluate(() => Reflect.get(window,"probe"))
    assert.deepEqual(result.posts,[path("once")])
    assert.deepEqual(result.reads,[read])
    assert.deepEqual(result.published,mode === "answered" ? ["run_fixture"] : [])
    assert.deepEqual(errors,[])
  })
}

test("the answer can be given again from the card a refusal brought back", async t => {
  const {page,errors} = await openCodevalancheChromiumBundle(t, await (script ??= build()), {fakeClock:true})
  await page.evaluate(() => Reflect.get(window,"start")("once","refused",false))
  for (const posts of [1,2]) {
    await page.getByTestId("playlist-approval-allow-once").first().click()
    await page.getByTestId("decision-undo").first().waitFor()
    assert.equal(await page.getByTestId("decision-failed").count(),0)
    assert.equal(await page.getByTestId("decision-card").count(),0)
    await page.clock.runFor(5001)
    await page.getByTestId("decision-failed").first().waitFor()
    assert.equal((await page.evaluate(() => Reflect.get(window,"probe"))).posts.length,posts)
  }
  assert.deepEqual(errors,[])
})

for (const mode of ["refused", "down", "http"]) {
  test("a refusal remains distinct from an inconclusive decision read: " + mode, async t => {
    const {page,errors} = await openCodevalancheChromiumBundle(t, await (script ??= build()), {fakeClock:true})
    await page.evaluate(mode => Reflect.get(window,"start")("once",mode,false),mode)
    await page.getByTestId("playlist-approval-allow-once").first().click()
    await page.getByTestId("decision-undo").first().waitFor()
    await page.clock.runFor(5001)
    const line = page.getByTestId(mode === "refused" ? "decision-failed" : "decision-unconfirmed").first()
    await line.waitFor()
    // A refused answer brings its card back at once; one that may have arrived only when its line is closed.
    if (mode === "refused") {
      await page.getByTestId("playlist-approval-allow-once").first().waitFor()
      assert.equal(await line.count(),1)
    } else assert.equal(await page.getByTestId("decision-card").count(),0)
    await line.getByRole("button").click()
    await page.getByTestId("playlist-approval-allow-once").first().waitFor()
    const result = await page.evaluate(() => Reflect.get(window,"probe"))
    assert.deepEqual(result.posts,[path("once")])
    assert.deepEqual(result.reads,mode !== "refused" ? [["run_fixture",false,null],read] : [["run_fixture",false,null]])
    assert.deepEqual(errors,[])
  })
}
