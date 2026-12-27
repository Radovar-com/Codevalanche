import {registerHooks} from "node:module"
import {existsSync} from "node:fs"
import assert from "node:assert/strict"
import test from "node:test"
const url=path=>new URL("../../" + path, import.meta.url).href
const base="app/studio/_components/"
const mocks={
  "./codevalancheObservedRunningWork":"watchObservedRunningWork",
  "./useCodevalancheRunningWork":"runningWorkStreamEnabled",
  "./codevalancheGeneratedImagesStore":"acceptCodevalancheGeneratedImageLiveEvent",
  "./containers/agentChatRunBoundarySignal.ts":"publishAgentChatRunBoundary",
  "@/lib/desktop/notifications/notificationStateRead":"notificationSessionScope",
  "@/lib/agent/codevalancheChatEvent":"normalizeCodevalancheChatEvent"
}
const aliases = registerHooks({resolve(id,ctx,next){
 if(Object.hasOwn(mocks,id)) return {shortCircuit:true,url:"data:text/javascript,export function "+mocks[id]+"(){throw Error('unexpected dependency')}"}
 if(id.startsWith("@/")) return {shortCircuit:true,url:url(id.slice(2)+(id.endsWith(".ts")?"":".ts"))}
 if(id.startsWith(".") && ctx.parentURL?.startsWith("file:") && existsSync(new URL(id+".ts",ctx.parentURL)))return {shortCircuit:true,url:new URL(id+".ts",ctx.parentURL).href}
 return next(id,ctx)
}})
const store=await import(url(base+"codevalancheAgentRunStepsStore.ts"))
const agents=await import(url(base+"codevalancheSubagentTranscriptStore.ts"))
aliases.deregister()
const runId="run_test"
const step=id=>({id,kind:"command",status:"done"})
const reply=steps=>async()=>Response.json({ok:true,runId,steps:{runId,format:"codevalanche.agent_run_steps.v1",settled:true,steps}})
test("partial first read is visible without settlement, next clean read restores the complete turn",async()=>{
 const load=(steps,force=false)=>store.loadCodevalancheAgentRunSteps(runId,{force,fetchImpl:reply(steps)})
 const read=()=>store.readCodevalancheAgentRunSteps(runId)
 await load([step("a"),null,step("b")])
 assert.equal(read().loadState,"error")
 assert.deepEqual(read().snapshot.steps.map(s=>s.id),["a","b"])
 assert.equal(read().nativeSettlement,null)
 await load([step("a"),step("c"),step("b")])
 assert.equal(read().loadState,"loaded")
 assert.equal(read().nativeSettlement.steps.length,3)
 await load([step("a"),null,step("b")],true)
 assert.equal(read().nativeSettlement.steps.length,3)
})
test("partial summaries keep independent neighbors and retry",async t=>{
 const agent=childId=>({childId,status:"working",format:"codevalanche.agent_subagent_transcript.v1"})
 let subagents=[agent("a"),null,agent("b")]
 t.mock.method(globalThis,"fetch",async()=>Response.json({ok:true,runId,subagents}))
 const read=()=>Array.from(agents.readCodevalancheSubagentSummaries(runId).keys())
 await agents.loadCodevalancheSubagentSummaries(runId)
 assert.deepEqual(read(),["a","b"])
 subagents=[agent("a"),agent("c"),agent("b")]
 await agents.loadCodevalancheSubagentSummaries(runId)
 assert.deepEqual(read(),["a","c","b"])
 subagents=[agent("a"),null]
 await agents.loadCodevalancheSubagentSummaries(runId,{force:true})
 assert.deepEqual(read(),["a","c","b"])
})
