import test from "node:test"
import assert from "node:assert/strict"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("a native receipt after the parent ends settles both the summary and the open agent's live transcript", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "app/studio/_components/useCodevalancheRunningWork": "exports.runningWorkStreamEnabled = true",
      "app/studio/_components/codevalancheObservedRunningWork": `
        exports.watchObservedRunningWork = (run,read) => { read(); return () => {} }
      `,
      "lib/agent/codevalancheAgentRunStepsClient": `
        const receipt = {childId:'late',status:'finished',report:'All done'}
        exports.fetchCodevalancheAgentSubagentSummaries = async () => ({ok:true,subagents:[receipt]})
        exports.fetchCodevalancheAgentSubagentTranscript = async () => ({ok:true,transcript:receipt})
      `,
    },
    entry: `
      import {createRoot} from "react-dom/client"
      import {ensureStudioEngineRun, ensureStudioEngineSubagents} from "@/app/studio/_components/codevalancheStudioEngineState"
      import {useCodevalancheSubagentSummaries,useCodevalancheSubagentTranscript} from "@/app/studio/_components/codevalancheSubagentTranscriptStore"
      const run = ensureStudioEngineRun("parent")
      const live = [{childId:"late",label:"Research",status:"working"}]
      ensureStudioEngineSubagents(run).fold = {has:()=>true,get:()=>live[0],summaries:()=>live}
      run.engineRunState = {status:"finished",finishedAt:new Date().toISOString()}
      function Probe() {
        const status = useCodevalancheSubagentSummaries("parent", {load:true,workingChildren:["late"]}).get("late")?.status
        const {transcript} = useCodevalancheSubagentTranscript("parent","late",{watching:status==="working"})
        return <p>{status} {transcript?.report}</p>
      }
      createRoot(document.getElementById("root")).render(<Probe/>)
      window.__ready = true
    `,
  })
  const {page,errors} = await openCodevalancheChromiumBundle(t,script)
  await page.waitForFunction(()=> document.querySelector("p")?.innerText === "finished All done",undefined,{timeout:1500})
    .catch(async () => assert.equal(await page.locator("p").innerText(), "finished All done"))
  assert.deepEqual(errors,[])
})
