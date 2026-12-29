import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate as nextTurn } from "node:timers/promises"
import { observeCodevalancheAgentRunningWorkStream } from "../../lib/agent/codevalancheAgentProtocolStreamClient.ts"

test("live running work accepts idle SSE comments and still drops a stalled producer", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let writer!: ReadableStreamDefaultController<Uint8Array>
  let signal: AbortSignal | undefined
  let cancellations = 0
  const body = new ReadableStream<Uint8Array>({
    start(controller) { writer = controller },
    cancel() { cancellations++ },
  })
  const seen: number[] = []
  const watching = observeCodevalancheAgentRunningWorkStream({
    signal: new AbortController().signal,
    fetchImpl: async (_url, init) => {
      signal = init?.signal ?? undefined
      return new Response(body, { headers: { "content-type": "text/event-stream" } })
    },
    onFrame(frame) { seen.push(frame.seq); return "accepted" },
  })
  const write = async (part: string) => {
    writer.enqueue(new TextEncoder().encode(part))
    await nextTurn()
  }
  await write('event: snapshot\ndata: {"kind":"snapshot","epoch":"e1","seq":1,"serverNowMs":1,"rows":[]}\n\n')
  for (let i = 0; i < 12; i++) {
    t.mock.timers.tick(10_000)
    await write(":\n\n")
  }
  assert.deepEqual(seen, [1])
  assert.equal(signal?.aborted, false)
  await write('event: delta\ndata: {"kind":"delta","epoch":"e1","seq":2,"changed":[],"deleted":["run_a"]}\n\n')
  assert.deepEqual(seen, [1, 2])
  t.mock.timers.tick(39_999)
  assert.equal(signal?.aborted, false)
  t.mock.timers.tick(1)
  assert.deepEqual(await watching, { kind: "closed" })
  assert.equal(signal?.reason.name, "TimeoutError")
  assert.equal(cancellations, 1)
  assert.equal(body.locked, false)
})
