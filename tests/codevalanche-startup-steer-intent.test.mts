import { test } from "node:test"
import assert from "node:assert/strict"
import { createAgentChatSubmitFixture } from "./_helpers/agentChatSubmitFixture.mts"

function setup(mode: "steer" | "queue", outcome: "refused" | "indeterminate" = "refused", queued: unknown[] = [], handingOver = false) {
  const seed = createAgentChatSubmitFixture()
  const calls: unknown[][] = []
  let attempted: { messageId: string } | undefined
  const fixture = createAgentChatSubmitFixture({ entry: {
    chat: { ...seed.entryPorts.chat, agentPrompt: "startup correction", isRunningAgent: true },
    chatInputRef: { current: { value: "startup correction" } } as never,
    agentChatRunActivity: { isRunning: true },
    followUpCapability: { steerSupported: true, effectiveBehavior: mode, unsupportedReason: null },
    activeStudioRunRegistry: { getServerRunId: () => "run_starting" },
    readQueuedPrompts: () => queued as never,
    queueHandOverChainRef: { current: new Map(handingOver ? [["ws:conv", Promise.resolve()]] : []) },
    steerRunningAgent: async (attempt) => { attempted = attempt; return outcome },
    queueFollowUpPrompt: (async (...args: unknown[]) => { calls.push(args); return "accepted" }) as never,
  } })
  return { calls, attempted: () => attempted, send: () => fixture.entryActions.handleRunAgentLoop({ preventDefault() {} } as never, null) }
}

test("an unwritten startup Steer retains its exact native attempt identity at the queue door", async () => {
  const f = setup("steer")
  assert.equal(await f.send(), "accepted")
  assert.deepEqual(f.calls[0][7], { runId: "run_starting", messageId: f.attempted()!.messageId, origin: "refused" })
})
test("explicit Queue and unconfirmed native delivery never acquire startup retry intent", async () => {
  const queued = setup("queue")
  assert.equal(await queued.send(), "accepted")
  assert.equal(queued.calls[0][7], undefined)
  const unknown = setup("steer", "indeterminate")
  assert.equal(await unknown.send(), "refused")
  assert.equal(unknown.calls.length, 0)
})
test("later Steer messages may follow only a startup-only queue for the same run", async () => {
  const row = { id: "first", body: "first", attachments: [], startupSteer: { runId: "run_starting", messageId: "earlier", origin: "refused" } }
  const f = setup("steer", "refused", [row])
  assert.equal(await f.send(), "accepted")
  const intent = f.calls[0][7] as {runId: string; messageId: string}
  assert.equal(intent?.runId, "run_starting")
  assert.ok(intent?.messageId)
  assert.equal(f.attempted(), undefined, "FIFO does not send the second message ahead of the head")
  const ordinary = setup("steer", "refused", [{ ...row, startupSteer: undefined }])
  await ordinary.send()
  assert.equal(ordinary.calls[0][7], undefined)
})

test("a second Enter during startup queue admission retains a candidate until the preceding snapshot is known", async () => {
  const f=setup("steer","refused",[],true)
  assert.equal(await f.send(),"accepted")
  assert.equal((f.calls[0][7] as {runId?:string})?.runId,"run_starting")
})
test("startup FIFO inheritance is rechecked after the preceding durable handover", async () => {
  for (const startup of [true,false]) {
    const rows={current:[] as any[]};let release!:()=>void
    const earlier=new Promise<void>(resolve=>{release=resolve})
    const seen:any[]=[]
    const seed=createAgentChatSubmitFixture()
    const fixture=createAgentChatSubmitFixture({followUp:{getConversationChatState:()=>({...seed.entryPorts.chat, queuedPrompts:rows.current}),
      queueHandOverChainRef:{current:new Map([["ws:conv",earlier]])},
      handleQueueAgentPrompt:async (_fast,_text,_at,observe)=>{seen.push(observe);return true},
    }})
    const intent={runId:"run_starting",messageId:"new-follower",origin:"new" as const}
    const sending=fixture.followUpActions.queueFollowUpPrompt("queue_not_empty","later",null,undefined,undefined,undefined,undefined,intent)
    assert.equal(seen.length,0)
    rows.current=[{id:"earlier",body:"earlier",attachments:[],...(startup?{startupSteer:{...intent,messageId:"earlier"}}:{})}]
    release();assert.equal(await sending,"accepted")
    assert.deepEqual(seen[0].startupSteer,startup?intent:undefined)
  }
})
