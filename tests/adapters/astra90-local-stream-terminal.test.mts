import assert from "node:assert/strict"
import test from "node:test"
import { parseCodevalancheDesktopLocalAiStreamingResponse as parse } from "../../lib/desktop/local-models/codevalancheDesktopLocalAiStreaming.ts"

const encoder = new TextEncoder()
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`

test("DONE completes the answer without waiting for HTTP EOF and releases the stream", async () => {
  let cancelled = false
  const deltas: unknown[] = []
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(frame({choices:[{delta:{content:"Ready"}}]})
        + frame({choices:[{delta:{},finish_reason:"stop"}]})
        + frame({choices:[],usage:{prompt_tokens:10,completion_tokens:2,total_tokens:12}})
        + "data: [DONE]\n\n"))
      // HTTP connection deliberately stays open after the protocol terminal.
    },
    cancel() { cancelled = true },
  })
  const result = await parse({body}, "llama-server", "m", false, () => null, delta => deltas.push(delta), 20, 20)
  assert.equal(result?.ok, true)
  assert.equal(result?.text, "Ready")
  assert.equal(result?.usage?.totalTokens, 12)
  assert.equal(cancelled, true)
  assert.deepEqual(deltas, [{text:"Ready",done:false},{text:"",done:true}])
})

test("finish_reason still waits for the later usage frame before DONE", async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(frame({choices:[{delta:{content:"Ready"},finish_reason:"stop"}]})))
    },
    pull(controller) {
      controller.enqueue(encoder.encode(frame({choices:[],usage:{prompt_tokens:7,completion_tokens:3,total_tokens:10}}) + "data: [DONE]\n\n"))
      controller.close()
    },
  }, { highWaterMark: 0 })
  const result = await parse({body}, "llama-server", "m", false, () => null)
  assert.equal(result?.usage?.totalTokens, 10)
})

test("malformed frames before DONE remain failures and native diagnostics are preserved", async () => {
  const malformed = new Response('data: broken\n\ndata: [DONE]\n\n')
  assert.equal((await parse(malformed, "llama-server", "m", false, () => null))?.ok, false)
  const native = new Response('{"message":{"content":"Ready"},"done":false}\n{"done":true,"metrics":{"inputTokens":3,"outputTokens":1}}\n')
  const result = await parse(native, "creator-local", "m", true, () => ({source:"native"}))
  assert.equal(result?.text, "Ready")
  assert.deepEqual(result?.diagnostics, {source:"native"})
})
