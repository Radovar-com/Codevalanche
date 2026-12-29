import {test} from "node:test"
import assert from "node:assert/strict"
import {createAgentChatSubmitFixture,type AgentChatSubmitEntryPorts} from "../_helpers/agentChatSubmitFixture.mts"
import {registerOpenPage} from "../../lib/desktop/codevalancheOpenPage.ts"
import {noteAgentChatPersonStop} from "../../app/studio/_components/containers/agentChatReturnedFollowUp.ts"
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

test("Stop during a page save keeps an earlier message out of the next live turn", async t => {
  const prompt = "Use this selection"
  const sent: string[] = []
  let runId = "before-stop", saves = 0
  let finishSave!: () => void
  const saving = new Promise<void>(resolve => { finishSave = resolve })
  t.after(registerOpenPage("ws", "conv", async () => {
    saves++
    await saving
    return { pageId: "page", version: 3, manualEdits: true }
  }))
  const seed = createAgentChatSubmitFixture({ model: MODEL })
  const chat = { ...seed.entryPorts.chat, isRunningAgent: true, agentPrompt: prompt }
  const fixture = createAgentChatSubmitFixture({ model: MODEL, entry: {
    chat, chatInputRef: { current: { value: prompt } as HTMLTextAreaElement },
    agentChatRunActivity: { isRunning: true },
    followUpCapability: { steerSupported: true, effectiveBehavior: "steer", unsupportedReason: null },
    readLiveRun: () => ({ isRunning: true, runId }),
    steerRunningAgent: async attempt => { sent.push(attempt.runId); return "delivered" },
  } })
  const send = () => fixture.entryActions.handleRunAgentLoop({ preventDefault() {} } as never)
  const first = send()
  assert.equal(saves, 1)
  noteAgentChatPersonStop("ws:conv")
  runId = "next-turn"
  finishSave()
  const outcome = await first
  assert.deepEqual(sent, [])
  assert.equal(outcome, "refused")
  assert.equal(fixture.entryPorts.chatInputRef.current?.value, prompt)
  assert.equal(await send(), "accepted")
  assert.deepEqual(sent, ["next-turn"])
})

for (const behavior of ["steer", "queue"] as const) {
  test("with a page open the next message never repeats the previous one, " + behavior, async t => {
    t.after(registerOpenPage("ws", "conv", async () => ({ pageId: "page", version: 3, manualEdits: true })))
    const seed = createAgentChatSubmitFixture({ model: MODEL })
    const sent: string[] = []
    let words = "First"
    const chat = { ...seed.entryPorts.chat, isRunningAgent: true, get agentPrompt() { return words } }
    const chatInputRef = { current: { get value() { return words } } as HTMLTextAreaElement }
    const fixture = createAgentChatSubmitFixture({ model: MODEL,
      ports: { dispatchChatActionForConversation: (_, action) => {
        if (action.type === "chat/setPrompt") words = action.prompt
      } },
      followUp: { chatInputRef, getConversationChatState: () => chat,
        handleQueueAgentPrompt: async (_, message) => { sent.push(message ?? ""); return true } },
      entry: {
        chat, chatInputRef, agentChatRunActivity: { isRunning: true },
        followUpCapability: { steerSupported: true, effectiveBehavior: behavior, unsupportedReason: null },
        readLiveRun: () => ({ isRunning: true, runId: "working" }),
        steerRunningAgent: async attempt => { sent.push(attempt.message); return "delivered" },
      },
    })
    const send = () => fixture.entryActions.handleRunAgentLoop({ preventDefault() {} } as never)
    assert.equal(await send(), "accepted")
    words += "Second"
    assert.equal(await send(), "accepted")
    assert.deepEqual(sent.map(message => message.split("\n\n")[0]), ["First", "Second"])
    for (const message of sent) {
      assert.equal(readCodevalancheUntrustedDataEnvelope(message.slice(message.indexOf("\n\n")).trim())?.source, "open artifact")
    }
    assert.equal(words, "")
  })
}
