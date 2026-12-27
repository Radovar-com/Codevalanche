import assert from "node:assert/strict"
import test from "node:test"
import { isWorkspaceConversationUnread } from "../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { mutateConversation } from "../../app/studio/_components/codevalancheStudioConversationData.ts"

test("viewing the answer clears it", () => {
  assert.equal(isWorkspaceConversationUnread({ lastActivityId: "run", readAt: "2026-09-08T10:02:00.000Z" }), false)
})

test("read receipts carry the server-confirmed activity and are not emitted for failed or mismatched reads", async t => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  const target = new EventTarget()
  Object.defineProperty(globalThis, "window", { configurable: true, value: target })
  t.after(() => { if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow); else Reflect.deleteProperty(globalThis, "window") })
  const receipts: unknown[] = []
  target.addEventListener("codevalanche-conversations-changed", event => receipts.push((event as CustomEvent).detail.readConversation))
  let status = 200
  const conversation = { id: "a", workspaceId: "workspace", readAt: "2026-09-08T10:05:00Z", lastActivityId: "reply", lastActivityOrder: "2026-09-08T10:04:00Z|1|reply" }
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ ok: status === 200, conversation }), { status }))
  const input = { workspaceId: "workspace", conversationId: "a", body: { read: true } }
  await mutateConversation(input)
  assert.deepEqual(receipts, [{ workspaceId: "workspace", conversationId: "a", lastActivityId: "reply", lastActivityOrder: conversation.lastActivityOrder }])
  conversation.workspaceId = "another-workspace"
  await mutateConversation(input)
  assert.equal(receipts.at(-1), undefined)
  status = 500
  await assert.rejects(mutateConversation(input))
  assert.equal(receipts.length, 2)
})
