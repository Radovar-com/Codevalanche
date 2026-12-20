import assert from "node:assert/strict"
import test from "node:test"
import { mutateConversation } from "../../app/studio/_components/codevalancheStudioConversationData.ts"

const saved = (pinned: boolean) => new Response(JSON.stringify({ ok: true, conversation: { id: "chat", workspaceId: "workspace", pinned } }))
test("rapid pin edits reach storage in gesture order, even while the first request is slow", async t => {
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  const writes: boolean[] = []
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const pin = JSON.parse(options.body).pinned
    writes.push(pin)
    if (writes.length === 1) await wait
    return saved(pin)
  })
  const first = mutateConversation({ workspaceId: "workspace", conversationId: "chat", body: { pinned: true } })
  const second = mutateConversation({ workspaceId: "workspace", conversationId: "chat", body: { pinned: false } })
  await new Promise(resolve => setImmediate(resolve))
  const beforeRelease = [...writes]
  release()
  await Promise.all([first, second])
  assert.deepEqual(beforeRelease, [true], "second write must wait for first commit")
  assert.deepEqual(writes, [true, false])
})
test("a failed pin does not strand later edits", async t => {
  let calls = 0
  t.mock.method(globalThis, "fetch", async () => ++calls === 1 ? new Response('{}', { status: 500 }) : saved(false))
  const first = mutateConversation({ workspaceId: "workspace", conversationId: "chat", body: { pinned: true } })
  const second = mutateConversation({ workspaceId: "workspace", conversationId: "chat", body: { pinned: false } })
  await assert.rejects(first)
  await second
  assert.equal(calls, 2)
})
