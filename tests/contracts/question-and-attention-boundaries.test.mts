import assert from "node:assert/strict"
import test from "node:test"
import { createCodevalancheStudioProjectsAttentionStore } from "../../app/studio/_components/codevalancheStudioProjectsAttentionStore.ts"

test("attention hints require two safe nonnegative revisions and tolerate extra fields", async () => {
  const path = "/api/codevalanche/workspaces/ws/projects/attention"
  const descriptor = { scopeKey: "fixture", workspaceId: "ws", conversationId: "coor",
    readUrl: path + "?conversationId=coor", streamUrl: path + "/stream?conversationId=coor" }
  let reads = 0
  let send: (frame: unknown) => void = () => assert.fail("stream not attached")
  const settle = () => new Promise<void>(resolve => setImmediate(resolve))
  const original = globalThis.fetch
  globalThis.fetch = async url => {
    if (url === descriptor.streamUrl) return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        send = frame => controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify(frame) + "\n\n"))
      },
    }))
    assert.equal(url, descriptor.readUrl)
    reads++
    return Response.json({ ok: true, registryRevision: reads, materializationRevision: reads, blocks: [] })
  }
  let release: (() => void) | undefined
  try {
    const store = createCodevalancheStudioProjectsAttentionStore(descriptor)
    release = store.subscribe(() => {})
    await settle()
    const before = reads
    assert.ok(before > 0)
    for (const invalid of [-1, 0.1, "7", null, undefined, Number.MAX_SAFE_INTEGER + 1]) {
      send({ registryRevision: invalid, materializationRevision: before + 1 })
      send({ registryRevision: before + 1, materializationRevision: invalid })
    }
    await settle()
    assert.equal(reads, before)
    send({ registryRevision: Number.MAX_SAFE_INTEGER, materializationRevision: 0, extra: true })
    await settle()
    assert.equal(reads, before + 1)
    send({ registryRevision: 0, materializationRevision: Number.MAX_SAFE_INTEGER })
    await settle()
    assert.equal(reads, before + 2)
  } finally {
    release?.()
    globalThis.fetch = original
  }
})
