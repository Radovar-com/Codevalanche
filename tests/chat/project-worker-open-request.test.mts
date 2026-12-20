import assert from "node:assert/strict"
import test from "node:test"
import { discardCodevalancheProjectWorkerOpen, requestCodevalancheProjectWorkerOpen, takeCodevalancheProjectWorkerOpen } from "../../app/studio/_components/codevalancheStudioProjectWorkerOpenRequest.ts"

const scope = { tenantId: "tenant-a", userId: "owner-a", workspaceId: "project-a", coordinatorConversationId: "coordinator-a", conversationId: "coordinator-a" }
const worker = { ...scope, conversationId: "worker-a", title: "Payment checks" }

test("a Projects worker waits for its exact coordinator and account, then is consumed once", () => {
  requestCodevalancheProjectWorkerOpen(worker)
  assert.equal(takeCodevalancheProjectWorkerOpen({ ...scope, conversationId: "worker-old" }), null)
  assert.equal(takeCodevalancheProjectWorkerOpen({ ...scope, workspaceId: "project-b" }), null)
  assert.equal(takeCodevalancheProjectWorkerOpen({ ...scope, userId: "owner-b" }), null)
  assert.deepEqual(takeCodevalancheProjectWorkerOpen(scope), worker)
  assert.equal(takeCodevalancheProjectWorkerOpen(scope), null)
})

test("a later task click replaces the pending worker and never selects the coordinator as its own worker", () => {
  requestCodevalancheProjectWorkerOpen(worker)
  const second = { ...worker, conversationId: "worker-b", title: "Accessibility checks" }
  requestCodevalancheProjectWorkerOpen(second)
  assert.deepEqual(takeCodevalancheProjectWorkerOpen(scope), second)
  requestCodevalancheProjectWorkerOpen({ ...worker, conversationId: scope.coordinatorConversationId })
  assert.equal(takeCodevalancheProjectWorkerOpen(scope), null)
})

test("leaving a scope drops its unconsumed request while preserving intentional navigation to another project", () => {
  requestCodevalancheProjectWorkerOpen(worker)
  discardCodevalancheProjectWorkerOpen(scope)
  assert.equal(takeCodevalancheProjectWorkerOpen(scope), null)
  const other = { ...worker, workspaceId: "project-b", coordinatorConversationId: "coordinator-b" }
  requestCodevalancheProjectWorkerOpen(other)
  discardCodevalancheProjectWorkerOpen(scope)
  assert.deepEqual(takeCodevalancheProjectWorkerOpen({ ...other, conversationId: other.coordinatorConversationId }), other)
})
