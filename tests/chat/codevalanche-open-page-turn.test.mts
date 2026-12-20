import {test} from "node:test"
import assert from "node:assert/strict"
import {createAgentChatSubmitFixture,type AgentChatSubmitEntryPorts} from "../_helpers/agentChatSubmitFixture.mts"
import {registerOpenPage} from "../../lib/desktop/codevalancheOpenPage.ts"
import {readCodevalancheUntrustedDataEnvelope} from "../../lib/agent/codevalancheUntrustedDataEnvelope.ts"

type Model = NonNullable<ReturnType<AgentChatSubmitEntryPorts["resolveChatModelSelectionForSubmit"]>["selectedChatModel"]>
const MODEL: Model = {
  id: "openai:gpt-6-astra",
  label: "Codex 6 Astra",
  provider: "openai",
  tier: "advanced",
  providerStatus: "ready",
  reasoningEfforts: ["low", "medium", "high"],
  defaultReasoningEffort: "medium",
  modelChoice: { driverId: "openai", modelId: "gpt-6-astra", connectionId: "conn_openai" as NonNullable<Model["modelChoice"]>["connectionId"], harnessId: "codex" },
}

test("a normal send awaits promotion and isolates the user's words from the selected board context",async()=>{
  let body="",fail=false
  const seed=createAgentChatSubmitFixture({model:MODEL})
  const chat={...seed.entryPorts.chat,agentPrompt:"Only update this one"}
  const fixture=createAgentChatSubmitFixture({model:MODEL,entry:{chat,submitDraftAfterPermission:async ticket=>{body=ticket.draft.body;return true}}})
  const send=()=>fixture.entryActions.handleRunAgentLoop({preventDefault(){}} as never,null)
  const end=registerOpenPage("ws","conv",async()=>{
    if(fail)throw Error()
    await Promise.resolve()
    return {board:{id:"board",selected:["B"],visible:["A","B"]},version:4,manualEdits:true}
  })
  try{
    assert.equal(await send(),"accepted")
    const data=readCodevalancheUntrustedDataEnvelope(body.slice(chat.agentPrompt.length).trim())
    assert.equal(data?.source,"open artifact")
    assert.deepEqual(JSON.parse(data!.content).board.selected,["B"])
    body="";fail=true
    assert.equal(await send(),"refused")
    assert.equal(body,"")
    assert.equal(chat.agentPrompt,"Only update this one")
  }finally{end()}
  assert.equal(await send(),"accepted")
  assert.equal(body,chat.agentPrompt)
})
