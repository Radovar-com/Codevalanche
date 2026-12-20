import assert from "node:assert/strict"
import test from "node:test"
import { isWorkspaceConversationUnread } from "../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { projectUnreadConversationNotifications } from "../../compat/motor-node/unread-notifications/workspaceUnreadNotifications.mts"
import { isNewWorkspaceConversationActivity } from "../../lib/codevalanche/workspace/workspaceConversationActivity.ts"
import { mutateConversation } from "../../app/studio/_components/codevalancheStudioConversationData.ts"

test("a background answer is unread even if its prompt was already viewed", () => {
  assert.equal(isNewWorkspaceConversationActivity("same-run", "2026-09-08T10:00:00.000Z|0|same-run", "same-run", "2026-09-08T10:01:00.000Z|1|same-run"), true)
})

test("viewing the answer clears it, while a running prompt is not a new answer", () => {
  assert.equal(isWorkspaceConversationUnread({ lastActivityId: "run", readAt: "2026-09-08T10:02:00.000Z" }), false)
  assert.equal(isNewWorkspaceConversationActivity("run", "2026-09-08T10:01:00.000Z|1|run", "run", "2026-09-08T10:02:00.000Z|1|run"), false)
})

test("notifications include completed unseen conversations and exclude drafts, running prompts and archived tasks", () => {
  const base = { id: "reply", title: "A reply", updatedAt: "2026-09-08T10:01:00.000Z", lastActivityId: "run", lastRunId: "run", lastActivityOrder: "2026-09-08T10:01:00.000Z|1|run", readAt: null, archived: false, deletedAt: null }
  const rows = [base, { ...base, id: "read", readAt: "2026-09-08T10:02:00.000Z" }, { ...base, id: "archive", archived: true }, { ...base, id: "deleted", deletedAt: "now" }, { ...base, id: "draft", lastActivityId: null }, { ...base, id: "running", lastActivityOrder: "2026-09-08T10:01:00.000Z|0|run" }]
  const items = projectUnreadConversationNotifications({ id: "workspace a", name: "Project" }, rows as never)
  assert.equal(items.length, 1)
  assert.equal(items[0].conversationId, "reply")
  assert.equal(items[0].href, "/studio?workspaceId=workspace%20a&conversationId=reply")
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
