import assert from "node:assert/strict"
import test from "node:test"
import { buildComposerPredictionContext } from "../../app/studio/_components/composerPredictionContext.ts"
const input={selectedWorkspace:{id:'workspace'},conversationId:'conversation',isRunningAgent:false,isSubmittingPrompt:false,pendingAttachments:[],queuedPrompts:[],chatModelPickerOpen:false,latestRun:{id:'old',status:'failed',summary:'',changedPaths:[]},desktopAgentProjection:{runId:'new',status:'external_diff_decided',assistantMessage:'Tests: 0 failed, 8 passed',changeSet:{applyStatus:'applied',changedPathCount:1}}} as any
test('actual native changed-file terminal status produces a completion and correct facts',()=>{
 const result=buildComposerPredictionContext(input,false)
 assert.equal(result.terminalKey,'new');assert.equal(result.facts.changed,true);assert.equal(result.facts.failed,false);assert.equal(result.facts.tests,'passed')
})
test('direct workspace audit counts real changes without requiring a diff card',()=>{
 const result=buildComposerPredictionContext({...input,desktopAgentProjection:{...input.desktopAgentProjection,status:'finished',changeSet:null,workspaceMutationAudit:{status:'captured',changedPaths:['file']}}},false)
 assert.equal(result.facts.changed,true)
})
test('unsettled, stopped and open model-picker states suppress predictions',()=>{
 for(const status of ['external_diff_ready','running','cancelled'])assert.equal(buildComposerPredictionContext({...input,desktopAgentProjection:{...input.desktopAgentProjection,status}},false).terminalKey,null)
 assert.equal(buildComposerPredictionContext({...input,chatModelPickerOpen:true},false).blocked,true)
})
