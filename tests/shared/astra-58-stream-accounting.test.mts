import assert from 'node:assert/strict'
import test from 'node:test'
import { installStreamAccounting } from '../../scripts/astra-58/streams.mjs'

test('SSE accounting distinguishes open bodies, cancelled bodies and released readers', async () => {
  const original=globalThis.fetch
  globalThis.fetch=async()=>new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('event: heartbeat\ndata: {}\n\n'))}}),{headers:{'content-type':'text/event-stream'}})
  try {
    installStreamAccounting()
    const response=await fetch('http://fixture.invalid'),reader=response.body!.getReader()
    await reader.read()
    assert.deepEqual((globalThis as any).__astra58Streams.stats(),{responses:1,activeBodies:1,openReaders:1})
    await reader.cancel()
    assert.deepEqual((globalThis as any).__astra58Streams.stats(),{responses:1,activeBodies:0,openReaders:1})
    reader.releaseLock()
    assert.deepEqual((globalThis as any).__astra58Streams.stats(),{responses:1,activeBodies:0,openReaders:0})
  } finally {globalThis.fetch=original;delete (globalThis as any).__astra58Streams}
})
