import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// "Waiting on you" with its real hooks, stores and run reader; only the desktop server is stood in for.
let bundle: Promise<string> | undefined
const build = () => bundle ??= buildCodevalancheChromiumBundle({
  stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB, "next/navigation": "const router={push(){}};exports.useRouter=()=>router;", "mermaid": "exports.__esModule=true;exports.default={};" },
  stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
  entry: `
    import React from "react"
    import {createRoot} from "react-dom/client"
    import {CodevalancheStudioSidebarProjectDecisions,useCodevalancheStudioSidebarDecisions} from "@/app/studio/_components/useCodevalancheStudioSidebarDecisions"
    import {refreshCodevalancheSession} from "@/lib/codevalanche/session/codevalancheSessionStore"
    import {windowRunState as replayCodevalancheAgentRunState} from "@/tests/_helpers/windowRunStates"
    if(!crypto.randomUUID)crypto.randomUUID=()=>"00000000-0000-4000-8000-"+Math.random().toString(16).slice(2,14).padEnd(12,"0")
    const ts="2026-12-22T07:00:00.000Z", lab=window.lab={...window.setup,runReads:0,overviewReads:0,discoveryReads:0,answers:[]}
    const base="/api/codevalanche/workspaces/shop/projects"
    const chat={id:"chat",title:"Fix the shop",updatedAt:ts}
    const events=[["run.started",{prompt:"Go",permissionSnapshot:[],workspace:{id:"shop",conversationId:"chat"}}],
      ["approval.requested",{approvalId:"ap",scope:"terminal.exec",nativeRequest:{commandPreview:"npm test"}}]]
      .map(([kind,payload],i)=>({id:"e"+i,runId:"run_a",seq:i+1,ts,payloadV:1,kind,payload}))
    const row={workspaceId:"shop",conversationId:"chat",runId:"run_a",summary:"Task",status:"waiting_approval",liveness:"live",needsAttention:"approval",
      attentionId:"ap",cancelRequested:false,activeChildCount:0,childCount:0,lastSeq:2,origin:"conversation",lastTs:ts}
    const down=()=>Response.json({ok:false,error:"native_request_timeout"},{status:503})
    window.fetch=async(url,init={})=>{
      const at=new URL(url,location.href), path=at.pathname
      const slow={"/agent/running":"running","/projects/approvals":"approvals"}
      const source=at.searchParams.get("attentionDiscovery")?"discovery":at.searchParams.get("view")==="overview"?"overview":Object.entries(slow).find(([end])=>path.endsWith(end))?.[1]
      if(source&&source===lab.held){ lab.asked=true; await new Promise(answer=>{lab.answer=answer}) }
      if(path.endsWith("/auth/session"))return Response.json({ok:true,session:{tenantId:"lab",userId:"guest"}})
      if(path.endsWith("/agent/running"))return Response.json({ok:true,runs:lab.waiting?[row]:[],serverNowMs:Date.now()})
      if(path.includes("/run_a")){ lab.runReads++; return lab.runGone?Response.json({ok:false,error:"run_not_found"},{status:404}):lab.runDown?down():Response.json({ok:true,runId:"run_a",events,state:replayCodevalancheAgentRunState(events)}) }
      if(at.searchParams.get("attentionDiscovery")){ lab.discoveryReads++
        return lab.discoveryDown?down():Response.json({ok:true,discovery:{workspaceId:"shop",conversationId:"coord",scopeKey:"scope",readUrl:base+"/attention?conversationId=coord",streamUrl:base+"/attention/stream?conversationId=coord",materializationRevision:0}}) }
      if(path===base&&init.method==="POST"){ const body=JSON.parse(init.body)
        if(body.action==="answer_owner_question"){ lab.answers.push(body)
          // missions.rs keeps only a free answer of at most 2,000 characters; without one questions.rs refuses.
          if("free" in body&&[...body.free].length>2000)return Response.json({ok:false,error:"missions_question_invalid",message:"Write the answer."},{status:400}) }
        return Response.json({ok:true}) }
      if(at.searchParams.get("view")==="overview"){ lab.overviewReads++
        return lab.overviewDown?down():Response.json({ok:true,view:{coordinatorConversationId:"coord",lifecycle:"active",finishedAt:null,localAccess:true,threads:[],tasks:[],ownerNotices:[],
          ownerQuestions:lab.question?[{requestId:"q1",state:"open",question:"Ship today?",recommended:0,atMs:1,options:[{label:"Yes",consequence:"It ships"},{label:"No",consequence:"It waits"}]}]:[]}}) }
      if(path===base+"/attention")return Response.json({ok:true,registryRevision:1,materializationRevision:0,blocks:[]})
      if(path===base+"/attention/stream")return new Response(new ReadableStream({start(){}}),{headers:{"content-type":"text/event-stream"}})
      return Response.json({ok:true,settings:{},items:[],cards:[],requests:[],openActions:[]})
    }
    const project={id:"shop",name:"Shop",tenantId:"lab",ownerId:"guest",rootDir:"C:/shop",createdAt:ts,updatedAt:ts,
      ...(lab.coordinator?{coordinatorSummary:{coordinatorConversationId:"coord"}}:{})}
    const sort=rows=>rows, options={}, rows=[chat]
    function App(){
      const decisions=useCodevalancheStudioSidebarDecisions({project,rows,sort,options,active:true})
      return <><output data-testid="count">{decisions.view.count}</output><CodevalancheStudioSidebarProjectDecisions workspace={project} rows={rows}
        coordinatorId={lab.coordinator?"coord":null} coordinator={null} decisions={decisions} otherProjects={[]} onOpenCoordinatorConversation={()=>{}}/></>
    }
    void refreshCodevalancheSession()
    createRoot(document.getElementById("root")).render(<App/>)
    window.__ready=true
  `,
})
const mount = async (t: TestContext, setup: Record<string, boolean | string>, options = {}) =>
  openCodevalancheChromiumBundle(t, `window.setup=${JSON.stringify(setup)};${await build()}`, options)

test("an agent's request whose run read failed is asked again, and is never shown as nothing waiting", async t => {
  const { page, errors } = await mount(t, { waiting: true, runDown: true }, { fakeClock: true })
  await page.getByTestId("count").getByText("1").waitFor()
  await page.waitForFunction(() => (window as any).lab.runReads >= 1)
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.equal(await page.getByTestId("decisions-empty").count(), 0, "one request waits: the panel must not say nothing does")
  await page.evaluate(() => { (window as any).lab.runDown = false })
  await page.clock.runFor(6_000)
  await page.getByTestId("decision-card").waitFor({ timeout: 4_000 })
  assert.deepEqual(errors.filter(error => !error.includes("503")), [])
})

test("a request whose run is gone does not keep the panel loading", async t => {
  const { page } = await mount(t, { waiting: true, runGone: true })
  await page.waitForFunction(() => (window as any).lab.runReads >= 1)
  await page.getByTestId("decisions-empty").waitFor({ timeout: 4_000 })
  assert.equal(await page.getByTestId("decisions-reading").count(), 0)
})

test("nothing waiting still says so, and a request whose read answers at once is drawn once", async t => {
  const quiet = await mount(t, {})
  await quiet.page.getByTestId("decisions-empty").waitFor()
  const asked = await mount(t, { waiting: true })
  await asked.page.getByTestId("decision-card").waitFor()
  assert.equal(await asked.page.evaluate(() => (window as any).lab.runReads), 1)
  assert.deepEqual([...quiet.errors, ...asked.errors], [])
})

// The first answer of each source is held back: until it comes, nobody knows whether something waits.
for (const held of ["running", "approvals", "discovery", "overview"]) test(`before the first answer of ${held} the panel says it is reading, never that nothing waits`, async t => {
  const { page, errors } = await mount(t, { coordinator: true, held })
  await page.waitForFunction(() => (window as any).lab.asked)
  await page.getByTestId("decisions-reading").waitFor({ timeout: 4_000 })
  assert.equal(await page.getByTestId("decisions-empty").count(), 0)
  await page.evaluate(() => { const { lab } = window as any; lab.held = null; lab.answer() })
  await page.getByTestId("decisions-empty").waitFor({ timeout: 4_000 })
  assert.equal(await page.getByTestId("decisions-reading").count(), 0)
  assert.deepEqual(errors, [])
})

test("a Coordinator part that could not be read says so, and Try again brings its question", async t => {
  const { page, errors } = await mount(t, { coordinator: true, question: true, overviewDown: true })
  await page.getByTestId("decisions-unavailable").waitFor({ timeout: 6_000 })
  assert.equal(await page.getByTestId("decisions-empty").count(), 0)
  await page.evaluate(() => { (window as any).lab.overviewDown = false })
  await page.getByTestId("decisions-unavailable").getByRole("button").click()
  await page.getByTestId("decision-card").getByText("Ship today?").waitFor()
  assert.equal(await page.getByTestId("decisions-unavailable").count(), 0)
  assert.deepEqual(errors.filter(error => !error.includes("503")), [])
})

test("a Coordinator found only on a later try still brings its question", async t => {
  const { page, errors } = await mount(t, { coordinator: true, question: true, discoveryDown: true }, { fakeClock: true })
  await page.waitForFunction(() => (window as any).lab.discoveryReads >= 1)
  await page.getByTestId("decisions-reading").waitFor({ timeout: 4_000 })
  assert.equal(await page.getByTestId("decisions-empty").count(), 0, "a read that failed says nothing about what waits")
  await page.evaluate(() => { (window as any).lab.discoveryDown = false })
  await page.clock.runFor(6_000)
  await page.getByTestId("decision-card").getByText("Ship today?").waitFor({ timeout: 4_000 })
  assert.deepEqual(errors.filter(error => !error.includes("503")), [])
})

test("a free answer longer than the engine takes is refused with its words kept, and goes once it is shortened", async t => {
  const { page, errors } = await mount(t, { coordinator: true, question: true }, { fakeClock: true })
  const other = page.getByTestId("provider-question-other")
  await other.fill("a".repeat(2_001))
  await page.getByTestId("provider-question-continue").click()
  await page.clock.runFor(6_000)
  assert.deepEqual(await page.evaluate(() => (window as any).lab.answers), [], "an answer the engine refuses is not sent")
  assert.equal((await other.inputValue()).length, 2_001, "the written answer stays in the card")
  await page.getByTestId("decision-answer-too-long").getByText("over 2,000 characters").waitFor()
  await other.fill("a".repeat(2_000))
  await page.getByTestId("provider-question-continue").click()
  assert.equal(await page.getByTestId("decision-answer-too-long").count(), 0)
  await page.clock.runFor(6_000)
  await page.waitForFunction(() => (window as any).lab.answers.length === 1)
  assert.equal(await page.evaluate(() => (window as any).lab.answers[0].free.length), 2_000)
  assert.deepEqual(errors, [])
})
