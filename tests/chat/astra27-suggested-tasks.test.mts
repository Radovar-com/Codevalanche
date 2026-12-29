import test from "node:test"
import assert from "node:assert/strict"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"

registerRepositoryImportResolution()
const { foldCodevalancheAgentRunSteps, parseCodevalancheAgentRunStepsSnapshot } = await import("../../lib/agent/codevalancheAgentRunSteps.ts")
const { projectCodevalancheHarnessSemanticEvent } = await import("../../lib/desktop/codevalancheDesktopHarnessSemanticEvent.ts")
const tool = "codevalanche_suggest_task"
const task = {ok:true,title:"Cover the parser",sentence:"Add tests for empty input in parser.ts."}
const step = (id: string, value: unknown) => ({id,kind:"tool",toolName:tool,label:tool,status:"done",output:{lines:[JSON.stringify(value)],omittedLineCount:0}})
const snapshot = (steps:unknown[]) => ({format:"codevalanche.agent_run_steps.v1",runId:"run",settled:true,steps})

test("only complete native receipts survive a settled run, through the real steps fold and wire reader", async () => {
  const events: CodevalancheAgentEvent[] = []
  function add(raw:unknown) {
    events.push({v:1,runId:"run",seq:events.length+1,ts:new Date().toISOString(),kind:"evidence.added",payloadV:1,
      payload:{toolCallId:"caller",capabilityId:"external_agent.run",providerId:"external-agent",kind:"stream_json",content:JSON.stringify(raw)}})
  }
  add(projectCodevalancheHarnessSemanticEvent({harnessId:"codex",raw:{type:"item/completed",threadId:"root",turnId:"turn",
    item:{type:"dynamicToolCall",id:"a",tool,status:"completed",success:true,arguments:{},contentItems:[{type:"inputText",text:JSON.stringify(task)}]}}}))
  add({type:"assistant",message:{content:[{type:"tool_use",id:"b",name:"mcp__codevalanche_permission__"+tool,input:{}}]}})
  add({type:"user",message:{content:[{type:"tool_result",tool_use_id:"b",content:[{type:"text",text:JSON.stringify({...task,title:"Cover imports",sentence:"Add tests for circular imports in parser.ts."})}]}]}})
  const wire = parseCodevalancheAgentRunStepsSnapshot(foldCodevalancheAgentRunSteps(events,{runState:{status:"finished",finishedAt:new Date().toISOString()}}))
  assert.equal(wire?.steps.length,2)
  const { readSuggestedTasks } = await import("../../app/studio/_components/suggestedTasks.ts")
  assert.deepEqual(readSuggestedTasks(wire,"run").map(t=>t.title),["Cover the parser","Cover imports"])
  assert.deepEqual(readSuggestedTasks(wire,"other"),[])
  assert.deepEqual(readSuggestedTasks({...wire!,settled:false},"run"),[])
})

test("reject malformed, failed, unrelated, command-like or duplicate rows and cap the list at three", async () => {
  const { readSuggestedTasks } = await import("../../app/studio/_components/suggestedTasks.ts")
  const wire = parseCodevalancheAgentRunStepsSnapshot(snapshot([
    {...step("outside",task),toolName:"read_file"}, {...step("wrong",task),label:"other · "+tool},
    {...step("failed",task),status:"failed"},step("slash",{...task,title:" /goal now"}),
    step("shell",{...task,sentence:"!run this in a shell"}),step("extra",{...task,command:"run"}),step("line",{...task,sentence:"hello\n/goal"}),
    step("bad",{...task,ok:false}),step("empty",{...task,title:" "}),step("hidden",{...task,sentence:"   "}),
    step("long",{...task,sentence:"x".repeat(161)}),step("a",task),step("b",task),
    ...[1,2,3].map(n=>step(String(n),{...task,title:"Check "+n,sentence:"Check input "+n+" in parser.ts."})),
  ]))
  assert.deepEqual(readSuggestedTasks(wire,"run").map(t=>t.id),["a","1","2"])
})

test("plain text waits for a click, dismiss sends nothing, a refusal stays and New chat sends all visible words", async t => {
  const data = snapshot([step("a",task),step("b",{...task,title:"Check <img src=x>",sentence:"Check tags in render.ts."}),step("c",{...task,title:"Update docs",sentence:"Document input in README."})])
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule:{
      "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/codevalancheAgentRunStepsStore":`exports.useCodevalancheAgentRunSteps = () => ({snapshot:${JSON.stringify(data)}})`,
    },
    entry:`
      import {createRoot} from "react-dom/client"
      import {SuggestedTasks,SuggestedTaskContext} from "@/app/studio/_components/CodevalancheSuggestedTasks"
      window.sent=[]
      const start = async (task,where,attempt) => { window.sent.push([task.title,task.sentence,where]); if(where==="new"){attempt.link("destination");attempt.sent("admission")} return window.sent.length !== 1 }
      const root=createRoot(document.getElementById("root"))
      window.draw=(scope,historical=false)=>root.render(
        <SuggestedTaskContext.Provider value={{scope,start,open:id=>window.opened=id,progress:()=>"Sent"}}>
          <SuggestedTasks runId="run" historical={historical}/>
        </SuggestedTaskContext.Provider>)
      window.draw("demo")
      window.__ready=true
    `,
  })
  const {page,errors} = await openCodevalancheChromiumBundle(t,script,{language:"en"})
  page.setDefaultTimeout(2500)
  const sent = () => page.evaluate(() => (window as unknown as {sent:string[][]}).sent)
  const rows = page.getByTestId("suggested-task")
  await rows.nth(2).waitFor()
  assert.equal(await page.locator("img").count(),0)
  assert.equal(await page.getByTestId("suggested-task-start").count(),3)
  assert.equal(await page.getByTestId("suggested-task-here").count(),0)
  assert.equal(await page.getByText(task.sentence).count(),0)
  await rows.last().getByTestId("suggested-task-title").click()
  await rows.last().getByTestId("suggested-task-dismiss").click()
  await rows.first().getByTestId("suggested-task-title").click()
  await page.getByText(task.sentence).waitFor()
  assert.equal(await page.getByTestId("suggested-task-here").count(),1)
  assert.deepEqual(await sent(),[])
  await rows.first().getByTestId("suggested-task-here").click()
  await rows.first().getByRole("status").waitFor()
  assert.equal(await rows.count(),2)
  await rows.first().getByTestId("suggested-task-retry").click()
  await rows.last().getByTestId("suggested-task-title").click()
  await rows.last().getByTestId("suggested-task-new").click()
  assert.deepEqual(await sent(),[[task.title,task.sentence,"here"],[task.title,task.sentence,"here"],["Check <img src=x>","Check tags in render.ts.","new"]])
  assert.equal(await rows.count(),2)
  await page.reload()
  await page.getByTestId("suggested-task-open").click()
  assert.equal(await page.evaluate(()=>(window as any).opened),"destination")
  assert.equal(await rows.count(),2)
  assert.equal(await rows.first().getByRole("status").count(),1)
  await page.evaluate(()=>(window as any).draw("other"))
  await rows.nth(2).waitFor()
  await page.evaluate(()=>(window as any).draw("demo",true))
  await page.getByTestId("suggested-task-open").waitFor()
  assert.equal(await rows.count(),2)
  assert.deepEqual(await sent(),[])
  assert.deepEqual(errors,[])
})
