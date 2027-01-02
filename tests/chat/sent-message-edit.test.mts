import assert from "node:assert/strict"
import test from "node:test"
import { availableSentEdits, matchesSentEditAnchor, acceptSentEditBranch, undoSentEditTurns, sentEditFiles, failedBeforeAgentWork } from "../../app/studio/_components/containers/sentMessageEdit.ts"

const row = (run: string, user: boolean) => ({
  id: "message:desktop-run-" + (user ? "user:" : "assistant:") + run, kind: user ? "user" as const : "agent" as const,
  relatedId: run, body: "Same text", changedPaths: [], origin: {taskId: "source", providerId: null},
})
const [one, firstAnswer, two, secondAnswer] = [row("first", true), row("first", false), row("second", true), row("second", false)] as const
const scope = {workspaceId: "ws", conversationId: "source", running: false, older: false, harnessId: "codex"}
const entries = [one, firstAnswer, two, secondAnswer]
const branch = {id: "new", forkedFromConversationId:"source", forkedFromMessageId:null, forkedFromRunId:null}
const target = (id: string) => availableSentEdits(scope, entries).get(id)!

test("in-place retry requires the latest failed turn and proof the agent never started", () => {
  const failed = {...secondAnswer,status:"blocked" as const}
  const cut = availableSentEdits(scope,[one,firstAnswer,two,failed]).get(two.id)!
  const call = {toolCallId:"external_second",capabilityId:"external_agent.run",providerId:"external-agent",status:"failed",
    error:{code:"run_failed_before_tool_start"},stdout:[],stderr:[]}
  const state = {runId:"second",status:"failed",finishedAt:"2026-11-17T08:41:00Z",workspace:{id:"ws",conversationId:"source"},
    toolCalls:[call],evidence:[],planProposals:[],externalDiffDecisions:[],degradedEvents:[],pendingApprovalIds:[],
    cancelRequested:false,recovery:null,pendingUserQuestion:null}
  assert.equal(failedBeforeAgentWork(cut,state),true)
  assert.equal(failedBeforeAgentWork(cut,{...state,toolCalls:[]}),true)
  for (const change of [{status:"cancelled"},{runId:"elsewhere"},{workspace:{id:"ws",conversationId:"elsewhere"}},
    {toolCalls:[{...call,startedAt:"then"}]}, {toolCalls:[{...call,error:{code:"timeout"}}]}, {toolCalls:[{...call,output:{}}]},
    {evidence:[{}]}, {degradedEvents:[{}]}, {evidence:null}, {recovery:{}}, {toolCalls:[call,call]}]) {
    assert.equal(failedBeforeAgentWork(cut,{...state,...change}),false)
  }
  for (const tail of [[failed,row("third",true)], [{...failed,changedPaths:["file"]}], [secondAnswer]]) {
    const later = availableSentEdits(scope,[one,firstAnswer,two,...tail]).get(two.id)!
    assert.equal(failedBeforeAgentWork(later,state),false)
  }
})

test("a run whose agent never started can be retried, and only on the engine's own word", () => {
  const cut = availableSentEdits(scope,[one,firstAnswer,two,{...secondAnswer,status:"blocked" as const}]).get(two.id)!
  const call = {toolCallId:"external_second",capabilityId:"external_agent.run",providerId:"external-agent",status:"failed",
    error:{code:"agent_start_timed_out"},stdout:[],stderr:[]}
  const entry = (content: object) => ({kind:"diagnostic",toolCallId:"external_second",content:JSON.stringify(content)})
  const claude = entry({format:"codevalanche.actor_spawn_failure.v1",actor:"claude",reason:"contained helper still starting at the limit"})
  const codex = (change = {}) => entry({format:"codevalanche.codex_actor_failure.v1",phase:"spawn",role:"primary",code:"agent_start_timed_out",...change})
  const state = {runId:"second",status:"failed",finishedAt:"2026-12-29T15:50:13Z",workspace:{id:"ws",conversationId:"source"},
    toolCalls:[call],evidence:[claude],planProposals:[],externalDiffDecisions:[],degradedEvents:[],pendingApprovalIds:[],
    cancelRequested:false,recovery:null,pendingUserQuestion:null}
  assert.equal(failedBeforeAgentWork(cut,state),true)
  assert.equal(failedBeforeAgentWork(cut,{...state,evidence:[codex()]}),true)
  for (const change of [{evidence:[]}, {evidence:[claude,{kind:"stream_json",content:"{}"}]}, {evidence:[{...claude,toolCallId:"other"}]},
    {evidence:[{...claude,content:"{"}]}, {toolCalls:[]}, {toolCalls:[{...call,stdout:["words"]}]}, {status:"cancelled"},
    {evidence:[entry({format:"codevalanche.actor_spawn_failure.v1",reason:"contained process closure unconfirmed"})]},
    {evidence:[codex({phase:"turn"})]}, {evidence:[codex({role:"cleanup"})]}, {evidence:[codex({code:""})]},
    {evidence:[entry({format:"codevalanche.actor_spawn_failure.v1",actor:"other",reason:"failed"})]}, {evidence:[codex({code:"process_closure_unconfirmed"})]}]) {
    assert.equal(failedBeforeAgentWork(cut,{...state,...change}),false,JSON.stringify(change))
  }
})

test("first sent message has no anchor, even if its question was repeated", () => {
  assert.equal(acceptSentEditBranch(target(one.id), branch), "new")
  assert.equal(acceptSentEditBranch(target(two.id), branch), null)
  assert.equal(availableSentEdits({...scope,older:true},entries).has(one.id), false)
})
test("middle edit verifies the exact end of the new branch, including with an older engine", () => {
  const match = {...branch, forkedFromMessageId:"desktop-run-assistant:first",forkedFromRunId:"first"}
  assert.equal(acceptSentEditBranch(target(two.id), match), "new")
  for (const invalid of [null, {}, {...match,id:"source"}, {...match,forkedFromMessageId:"desktop-run-user:second"},
    {...match,forkedFromRunId:"second"}, {...match,forkedFromConversationId:"peer"}]) {
    assert.equal(acceptSentEditBranch(target(two.id), invalid), null)
  }
})
test("no edit on a running, unsupported, steered, synthetic or imported prompt", () => {
  for (const disabled of [{running:true}, {harnessId:"opencode"}, {harnessId:null}]) {
    assert.equal(availableSentEdits({...scope,...disabled},entries).size, 0)
  }
  for (const extra of [{promptOrigin:"harness_turn" as const},{promptOrigin:"projects" as const},
    {id:"message:desktop-run-steer:first:1"}, {origin:{taskId:"elsewhere",providerId:null}}]) {
    assert.equal(availableSentEdits(scope,[{...one,...extra}]).size,0)
  }
})
const file = {kind:"document" as const, fileName:"notes.txt", mimeType:"text/plain", sizeBytes:4, id:"file",batchId:"batch"}
test("attachment IDs and batches survive, incomplete or mixed batches cannot silently lose a file", () => {
  assert.deepEqual(sentEditFiles([file],"ws")?.map(f=>[f.id,f.batchId,f.status]), [["file","batch","ready"]])
  assert.equal(sentEditFiles([{...file,batchId:undefined}],"ws"),null)
  assert.equal(sentEditFiles([file,{...file,id:"2",batchId:"other"}],"ws"),null)
  assert.equal(sentEditFiles([{...file,origin:"agent"}],"ws"),null)
})

for (const harnessId of ["codex","claude-code"]) test(harnessId + " needs the actual preceding turn in the same connection", () => {
  const choice = {harnessId, driverId:"driver", connectionId:"connection"}
  const turn = harnessId === "codex"
    ? {eventType:"turn/completed",raw:{threadId:"thread",turn:{id:"turn"}}}
    : {type:"assistant",uuid:"11111111-2222-3333-4444-555555555555",message:{model:"model"}}
  const state = {
    workspace:{id:"ws",conversationId:"source"}, runId:"first", engine:{modelChoice:choice},
    evidence:[{kind:"stream_json",content:JSON.stringify({type:"system",subtype:"init",codevalanche_session_fingerprint:"a".repeat(64)})},
      {kind:"stream_json",content:JSON.stringify(turn)}],
    toolCalls:[{capabilityId:"external_agent.run",output:{codex:{threadId:"thread"}}}],
  }
  const cut = availableSentEdits({...scope,harnessId},entries).get(two.id)!
  assert.equal(matchesSentEditAnchor(cut, choice, state),true)
  for(const mismatch of [{workspace:{id:"ws",conversationId:"other"}},{runId:"second"},{evidence:[]},
    {engine:{modelChoice:{...choice,connectionId:"other"}}}]) {
    assert.equal(matchesSentEditAnchor(cut,choice,{...state,...mismatch}),false)
  }
})

test("file undo is optional, newest first, and preserves a human edit without trying an older snapshot over it", async () => {
  const runs: string[] = []
  const turns = [{runId:"third",paths:["c"]},{runId:"second",paths:["b"]},{runId:"first",paths:["a"]}]
  const change = async (id:string) => {
    runs.push(id)
    return id === "second" ? {ok:false,conflicts:["b"]} : {ok:true}
  }
  assert.deepEqual(await undoSentEditTurns(false,turns,()=>true,change),[])
  assert.deepEqual(runs,[])
  assert.deepEqual(await undoSentEditTurns(true,turns,()=>true,change),["b","a"])
  assert.deepEqual(runs,["third","second"])
})
test("uncertain undo, a refused turn, or a stale screen stops earlier file writes", async () => {
  const turns = [{runId:"third",paths:["c"]},{runId:"second",paths:["b"]}]
  const failed = async () => { throw new Error("transport") }
  assert.deepEqual(await undoSentEditTurns(true,turns,()=>true,failed),["c","b"])
  assert.deepEqual(await undoSentEditTurns(true,turns,()=>false,async()=>assert.fail()),["c","b"])
})
