import { getEnvironment } from "../../lib/config/environment.ts"
import test from "node:test"
import assert from "node:assert/strict"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
import { buildCodevalancheChromiumBundle, createCodevalancheStudioTranslatorStub, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

import { readTexts } from "../../scripts/texts/store.mjs"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"
import path from "node:path"

registerRepositoryImportResolution()
const { createCodevalancheAgentSubagentTranscriptFold } = await import("../../lib/agent/codevalancheAgentSubagentTranscripts.ts")
const { encodeCodevalancheCodexSubagentThreadEvent } = await import("../../lib/agent/codevalancheAgentCodexSubagentThreadEvents.ts")

test("only a witnessed live child turn is controllable, even without completion timing", () => {
  const fold = createCodevalancheAgentSubagentTranscriptFold({})
  let seq = 0
  function notify(threadId: string, method: string, id: string | null) {
    const content = encodeCodevalancheCodexSubagentThreadEvent({ threadId, method, turn: { id } })
    fold.accept({ seq: ++seq, runId: "run", ts: new Date().toISOString(), kind: "evidence.added",
      payload: { kind: "stream_json", content } } as Parameters<typeof fold.accept>[0])
  }
  notify("idle", "turn/started", null)
  notify("first", "turn/started", "a")
  notify("second", "turn/started", "b")
  assert.equal(fold.canControl("first"), true)
  assert.equal(fold.canControl("idle"), false)
  assert.equal(fold.canControl("unknown"), false)
  notify("first", "turn/completed", "a")
  assert.equal(fold.canControl("first"), false)
  assert.equal(fold.canControl("second"), true)
  fold.acceptRunState({status:"finished",finishedAt:new Date().toISOString()})
  assert.equal(fold.canControl("second"), false)
})

test("the one chat row opens an existing pane, routes a draft and Stop only to its chosen agent and restores focus", async t => {
  const folder = getEnvironment().ASTRA_SUBAGENT_SHOTS
  const language = getEnvironment().ASTRA_SUBAGENT_LANG === "ar" ? "ar" : "en"
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": createCodevalancheStudioTranslatorStub({
        "studio.subagents.title": "Agents",
        "studio.subagents.message": "Message this agent…",
        "studio.subagents.working": {one:"{count} agent working",other:"{count} agents working"},
        "studio.subagents.finished": {one:"{count} agent finished",other:"{count} agents finished"},
        ...readTexts("en"), ...readTexts(language),
      }, language),
      "lib/localization/codevalancheLocalizationRuntime": "exports.useCodevalancheTextDirection = () => document.documentElement.dir",
      "app/studio/_components/codevalancheStudioEngineState": `
        exports.readStudioEngineRun = runId => ({subagents:{fold:{canControl: childId => runId === "run" && ["active","next"].includes(childId)}}})
      `,
      "app/studio/_components/codevalancheAgentRunStepsStore": "",
      "app/studio/_components/useCodevalancheRunningWork": "exports.runningWorkStreamEnabled = true",
      "app/studio/_components/codevalancheSubagentTranscriptStore": `
        exports.useCodevalancheSubagentSummaries = () => new Map()
        exports.useCodevalancheSubagentTranscript = (runId,childId) => ({
          transcript:{
            status:childId==="ended"?"finished":"working",
            prompt:"Check how the filters are reset when the user changes projects.",
            model:childId==="active"?"gpt-5.4":null,
            report:childId==="ended"?"The reset happens only when the project changes.":null,
            steps:{steps:[{id:"s",kind:"search",label:"filters in index.ts",status:"done"}],
              narration:[{id:"line",kind:"message",text:"I found the reset handler. I’ll check when it runs.",beforeStepId:null}]}},
          loadState:"loaded",
        })
      `,
    },
    entry: `
      import {createRoot} from "react-dom/client"
      import {StrictMode,useRef,useState} from "react"
      import {SubagentGroupRow} from "@/app/studio/_components/CodevalancheSubagentGroupRow"
      import {SubagentPaneProvider, useSubagentPaneAvailable} from "@/app/studio/_components/SubagentPaneContext"
      import {SubagentPane} from "@/app/studio/_components/SubagentPane"
      import {CodevalancheStudioPaneHost} from "@/app/studio/_components/CodevalancheStudioPaneHost"
      import {useCodevalancheStudioPanes} from "@/app/studio/_components/useCodevalancheStudioPanes"
      import {CodevalancheStudioChatMessageView as Message} from "@/app/studio/_components/CodevalancheStudioChatMessageView"
      import {createCodevalancheStudioConversationPaneStore} from "@/app/studio/_components/codevalancheStudioConversationPanes"
      const store = createCodevalancheStudioConversationPaneStore({storage:()=>null})
      window.sent = []
      window.fetch = async (path,init) => {
        const body = JSON.parse(init.body)
        window.sent.push([path,body])
        if (window.sent.length === 1) throw new Error("offline")
        if (window.sent.length === 2) await new Promise(resolve=>window.release=resolve)
        return body.action === "stop" ? Response.json({ok:false,error:"child_not_running"},{status:409}) : Response.json({ok:true})
      }
      const activities = ["ended","active","next"].map((childId,i)=>({
        childId,label:["Project settings","Filter logic","Test coverage"][i],
        detail:["","Reading index.ts","Checking project tests"][i],
        startedAt:new Date(Date.now() - [40000,85000,51000][i]).toISOString(),updatedAt:new Date().toISOString(),
        source:childId==="ended"?"claude_cli":"codex_app_server",status:childId==="ended"?"finished":"working"
      }))
      function Conversation(){
        const [ended,finish] = useState(false)
        window.finish = ()=>finish(true)
        const found = useSubagentPaneAvailable("run","active")
        const other = useSubagentPaneAvailable("run","missing")
        return <main data-found={found && !other} className="flex-1 min-w-0 overflow-auto space-y-6 p-8">
          <Message messageId="question" role="user" literalText="Check whether switching projects clears my filters." />
          <Message messageId="answer" role="assistant">
            <p dir="auto" className="mb-3">I’m checking the reset handler and the project tests.</p>
            <SubagentGroupRow part={{id:"part",activities:ended?activities.map(a=>({...a,status:"finished"})):activities,runId:"run"}} />
          </Message>
        </main>
      }
      function Preview(){
        const composerHostRef = useRef(null)
        const [scope,change] = useState("chat")
        window.change = change
        const panes = useCodevalancheStudioPanes({store,workspaceId:"demo",conversationId:scope,composerHostRef})
        return <SubagentPaneProvider panes={panes} scope={scope}>
          <div className="relative flex h-screen bg-[var(--cv-surface)] text-platform-body text-[var(--cv-fg)]" ref={panes.contentAreaRef}>
            <Conversation/>
            {panes.anyOpen && <div ref={panes.regionRef} style={panes.narrow?{position:"absolute",inset:0}:{position:"relative",width:410}}/>}
            <CodevalancheStudioPaneHost panes={panes} names={{tasks:"Agents"}} renderPane={(kind,chrome)=><SubagentPane controls={chrome.controls}/>} />
          </div>
        </SubagentPaneProvider>
      }
      createRoot(document.getElementById("root")).render(<StrictMode><Preview/></StrictMode>)
      window.__ready = true
    `,
  })
  const {page,errors} = await openCodevalancheChromiumBundle(t,script,{language,direction:language==="ar"?"rtl":"ltr",
    viewport:{width:1160,height:620},initialCss:await motionRegressionCss(),theme:"light"})
  page.setDefaultTimeout(3000)
  const toggle = page.getByTestId("codevalanche-subagent-tree-toggle")
  const panel = page.getByTestId("codevalanche-subagent-pane")
  const row = (id:string) => panel.getByTestId("codevalanche-subagent-tree-row-"+id)
  const field = panel.getByTestId("codevalanche-subagent-message-input")
  const back = panel.getByTestId("codevalanche-subagent-back")
  const stop = page.getByTestId("codevalanche-subagent-stop")
  const shot = async (state:string) => {
    if (!folder) return
    for (const width of [1160,420]) for (const theme of ["light","dark"]) {
      await page.setViewportSize({width,height:620})
      await page.evaluate(dark=>document.documentElement.classList.toggle("dark",dark),theme==="dark")
      await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= window.innerWidth))
      await page.screenshot({path:path.join(folder,[language,state,width,theme].join("-")+".png"), animations:"disabled"})
    }
    await page.setViewportSize({width:1160,height:620})
  }
  await toggle.waitFor()
  assert.equal(await panel.count(),0)
  assert.equal(await page.locator("main").getAttribute("data-found"),"true")
  assert.equal(await toggle.innerText(),"2 agents working")
  await shot("row")
  await toggle.click()
  await row("active").waitFor()
  assert.equal(await stop.count(),0, "Opening the list must not expose an individual agent control in chat")
  assert.equal(await page.locator("main [data-agent-id]").count(),0)
  assert.deepEqual(await panel.locator("[data-agent-id]").evaluateAll(nodes=>nodes.map(node=>node.getAttribute("data-agent-id"))),["active","next","ended"])
  if (language === "ar") {
    assert.equal(await panel.evaluate(el => getComputedStyle(el).direction), "rtl")
    assert.equal(await toggle.locator("bdi").evaluate(el => getComputedStyle(el).direction), "ltr")
  }
  await shot("list")
  await row("active").press("Enter")
  await field.fill("Check project changes too.")
  await shot("agent")
  await page.setViewportSize({width:420,height:620})
  await field.press("Escape")
  await row("next").click()
  assert.equal(await field.inputValue(),"")
  await field.fill("Keep the tests separate.")
  await back.click()
  await row("ended").click()
  assert.equal(await stop.count(),0)
  assert.equal(await field.count(),0)
  assert.match(await panel.innerText(),/reset happens only/)
  await back.click()
  await page.getByTestId("codevalanche-pane-close-tasks").click()
  await panel.waitFor({state:"detached"})
  assert.ok(await toggle.evaluate(el=>document.activeElement===el))
  await toggle.press("Enter")
  await row("active").click()
  assert.match(await panel.innerText(),/filters in index.ts/)
  assert.equal(await field.inputValue(),"Check project changes too.")
  await field.press("Enter")
  await panel.getByRole("status").last().waitFor()
  assert.equal(await field.inputValue(),"Check project changes too.")
  await field.press("Enter")
  await page.waitForFunction(()=> "release" in window)
  const switchChat = async (target: string) => page.evaluate(next=>(window as unknown as {change:(value:string)=>void}).change(next), target)
  await switchChat("second")
  await panel.waitFor({state:"detached"})
  await toggle.click()
  await row("active").click()
  assert.equal(await field.inputValue(),"")
  await field.fill("This draft belongs to another conversation.")
  await page.evaluate(()=>(window as unknown as {release:()=>void}).release())
  assert.equal(await field.inputValue(),"This draft belongs to another conversation.")
  await switchChat("chat")
  await panel.waitFor({state:"detached"})
  await toggle.click()
  await row("active").click()
  await panel.getByText("Check project changes too.", {exact:true}).waitFor()
  await shot("delivery")
  await page.setViewportSize({width:420,height:620})
  await stop.click()
  await stop.waitFor({state:"hidden"})
  assert.ok((await panel.innerText()).includes(readTexts(language)["studio.core.subagentFinished"] ?? "Finished"))
  await back.click()
  await row("next").click()
  assert.equal(await field.inputValue(),"Keep the tests separate.")
  await field.press("Escape")
  await page.keyboard.press("Escape")
  await panel.waitFor({state:"detached"})
  assert.ok(await toggle.evaluate(el=>document.activeElement===el))
  await page.evaluate(()=>(window as unknown as {finish:()=>void}).finish())
  await page.getByText("3 agents finished").waitFor()
  assert.equal(await panel.count(),0)
  await shot("finished")
  const sent = await page.evaluate(() => (window as unknown as {sent:[string,{childId:string,action:string}][]}).sent)
  assert.deepEqual(sent.map(([url,body])=>[url,body.childId,body.action]), ["message","message","stop"].map(action=>["/api/codevalanche-desktop/agent/runs/run/subagents","active",action]))
  assert.deepEqual(errors,[])
})
