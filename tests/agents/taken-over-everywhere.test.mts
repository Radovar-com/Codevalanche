import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheStudioDecisions } from "../../app/studio/_components/codevalancheStudioDecisionsModel.ts"
import { buildCodevalancheStudioTeam } from "../../app/studio/_components/codevalancheStudioTeamModel.ts"

// F02-D2: work another agent took over asks the owner nothing more, in the list and in Decisions alike.
const read = (more: object) => {
  const tasks = [{ assignmentId: "f", conversationId: "chat-f", title: "Work f", takeover: { state: "started", by: "g" }, ...more }]
  const overview = { tasks, coordinatorConversationId: "coord" }
  const view = buildCodevalancheStudioDecisions({ workspaceId: "w1", conversations: [], running: [], projections: new Map(), tasks, overview } as never)
  const row = buildCodevalancheStudioTeam({ workspaceId: "w1", overview, view, running: [], coordinatorTitle: "Coordinator" } as never).rows[0]!
  return { row: `${row.section}:${row.state}`, count: view.count, waiting: view.waiting.length, working: view.working.length, canClose: view.canClose.length }
}
const over = { row: "finished:taken_over", count: 0, waiting: 0, working: 0, canClose: 1 }

test("a decision the old agent waited for ends with the takeover", () => {
  assert.deepEqual(read({ state: "done_not_verified", ownerStatus: { group: "needs_owner", ownerNeed: "accept_or_send_back" }, check: { outcome: "unable" } }), over)
  assert.deepEqual(read({ state: "done_not_verified", ownerStatus: { group: "to_check" } }), over)
  assert.deepEqual(read({ state: "stopped", ownerStatus: { group: "can_close" } }), over)
})

test("an old agent the owner put to work again is not called finished", () => {
  assert.equal(read({ state: "working", ownerStatus: { group: "working" } }).row, "working:working")
})
