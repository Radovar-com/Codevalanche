import assert from "node:assert/strict"
import test from "node:test"
import { createServer } from "node:http"
import { observeCodevalancheAgentRunStream, runCodevalancheAgentNextActionsStreamed } from "../../lib/agent/codevalancheAgentProtocolStreamClient.ts"

const event = { v: 1, runId: "soak", seq: 1, ts: "2026-10-25T12:00:00Z", kind: "tool.stdout", payloadV: 1, payload: { chunk: "long answer" } }
for (const observe of [false, true]) {
  test(`${observe ? "observation" : "execution"} closes its SSE body when a subscriber throws`, async () => {
    let cancelled = 0
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode(`event: agent_event\ndata: ${JSON.stringify(event)}\n\n`)) }, cancel() { cancelled++ } })
    const input = { afterSeq: 0, fetchImpl: async () => ({ ok: true, body }), onEvent() { throw new Error("subscriber failed") } }
    if (observe) await observeCodevalancheAgentRunStream("soak", input)
    else await assert.rejects(runCodevalancheAgentNextActionsStreamed("soak", input), /subscriber failed/)
    assert.equal(cancelled, 1, "the HTTP/SSE subscription must be cancelled on consumer failure")
    assert.equal(body.locked, false, "the consumer must release its reader")
  })
  test(`${observe ? "observation" : "execution"} releases the reader at EOF and after a terminal frame`, async () => {
    for (const terminal of [false, true]) {
      let cancelled = 0
      const body = new ReadableStream<Uint8Array>({ start(controller) {
        if (terminal) controller.enqueue(new TextEncoder().encode(observe ? 'event: observe_end\ndata: {"reason":"settled"}\n\n' : 'event: final_response\ndata: {"ok":true,"requestId":"soak","runId":"soak"}\n\n'))
        else controller.close()
      }, cancel() { cancelled++ } })
      const input = { afterSeq: 0, fetchImpl: async () => ({ ok: true, body }), onEvent() {} }
      if (observe) await observeCodevalancheAgentRunStream("soak", input)
      else await runCodevalancheAgentNextActionsStreamed("soak", input)
      assert.equal(body.locked, false)
      assert.equal(cancelled, terminal ? 1 : 0)
    }
  })
}

for(const observe of [false,true]) test(`${observe ? "observation" : "execution"} closes a real HTTP SSE subscription on consumer failure`, async () => {
  let closeResponse!:()=>void
  const closed=new Promise<void>(resolve=>{closeResponse=resolve})
  const server=createServer((_request,response)=>{
    response.writeHead(200,{"content-type":"text/event-stream"})
    response.write(`event: agent_event\ndata: ${JSON.stringify(event)}\n\n`)
    response.once("close",closeResponse)
  })
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve))
  const address=server.address(); assert.ok(address && typeof address!=="string")
  const input={afterSeq:0,fetchImpl:async()=>fetch(`http://127.0.0.1:${address.port}/events`),onEvent(){throw new Error("HTTP consumer failed")}}
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    if(observe) await observeCodevalancheAgentRunStream("soak",input)
    else await assert.rejects(runCodevalancheAgentNextActionsStreamed("soak",input),/HTTP consumer failed/)
    await Promise.race([closed,new Promise((_,reject)=>{timeout=setTimeout(()=>reject(new Error("HTTP SSE response remained open")),2000)})])
  } finally {clearTimeout(timeout);server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()))}
})
