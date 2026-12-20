import assert from "node:assert/strict"
import test from "node:test"

import { describeCodevalancheCoordinatorAgentRow } from "../../app/studio/_components/codevalancheCoordinatorAgentRowModel.ts"

/**
 * Plan in chat 5.4 (Maintainer, 7 Dec 2026, variant A): in the Coordinator's own
 * conversation each assigned agent's row says its counter and its state:
 * "1 of 4", "waiting for your approval", "stopped by you", "done", "verified".
 */
const steps = [{ text: "a", done: true }, { text: "b", done: false }, { text: "c", done: false }, { text: "d", done: false }]
const approval = { itemId: "i", requestRevision: 1, requestReceiptRef: "r", itemRevision: 1, status: "unresolved", label: "Run npm test", threadId: "t", conversationId: "c",
  request: { kind: "approval", runId: "run", approvalId: "ap", scope: "shell" } } as never

test("5.4 each agent's row says its counter and its state in plain words", () => {
  assert.deepEqual(describeCodevalancheCoordinatorAgentRow({ state: "waiting_on_you", stoppedBy: null, attentionItems: [approval], steps }),
    { counter: "1 of 4", state: "waiting for your approval" })
  assert.equal(describeCodevalancheCoordinatorAgentRow({ state: "stopped", stoppedBy: { kind: "human", id: "me" }, attentionItems: [], steps }).state, "stopped by you")
  assert.equal(describeCodevalancheCoordinatorAgentRow({ state: "done_not_verified", stoppedBy: null, attentionItems: [] }).state, "done")
  assert.deepEqual(describeCodevalancheCoordinatorAgentRow({ state: "verified", stoppedBy: null, attentionItems: [] }), { counter: null, state: "verified" })
  assert.equal(describeCodevalancheCoordinatorAgentRow({ state: "working", stoppedBy: null, attentionItems: [], steps }).counter, "1 of 4")
})
