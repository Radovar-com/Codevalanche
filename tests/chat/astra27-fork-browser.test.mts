import { test } from "node:test"
import assert from "node:assert/strict"
import { resolveBrowserOperation } from "../../desktop/bridge/browser/dispatch.mjs"

test("the browser carries a typed request to branch before the selected message", () => {
  const branch = (payload: Record<string, unknown>) => resolveBrowserOperation({
    operationId: "conversations.fork", params: { workspaceId: "ws_one", conversationId: "cwc_one" }, payload,
  })
  const before = { sourceMessageId: "message:m1", beforeSourceMessage: true }
  assert.deepEqual(branch(before).body, before)
  assert.equal(branch({ ...before, beforeSourceMessage: "true" }).ok, false)
  assert.deepEqual(branch({ sourceMessageId: "message:m1" }).body, { sourceMessageId: "message:m1" })
})
