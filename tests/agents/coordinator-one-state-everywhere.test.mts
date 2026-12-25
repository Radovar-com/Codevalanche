import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheStudioDecisions } from "../../app/studio/_components/codevalancheStudioDecisionsModel.ts"
import { buildCodevalancheStudioTeam } from "../../app/studio/_components/codevalancheStudioTeamModel.ts"
import { buildCodevalancheStudioWorkerDock } from "../../app/studio/_components/codevalancheStudioCoordinatorWorkerDockModel.ts"

// F01: the project panel and the Coordinator's dock read one overview; for the same agent they never say opposite things.
const task = (id: string, more: object) => ({ assignmentId: id, conversationId: `chat-${id}`, title: id, state: "running", ownerStatus: { group: "working" }, ...more })
const tasks = [
  task("working", {}), task("queued", { state: "queued" }), task("limit", { waitingForLimit: true }),
  task("paused", { pausedWithProject: true }), task("stopping", { stopping: true }), task("unconfirmed", { stopping: true, stopUnconfirmed: true }),
  task("blocked", { state: "queued", queueReason: "dependency_failed" }),
  task("check", { state: "reported", ownerStatus: { group: "to_check" } }), task("rechecking", { state: "reported", ownerStatus: { group: "to_check" }, check: { rerunning: true, verification: "stale" } }),
  task("asks", { state: "reported", ownerStatus: { group: "needs_owner", ownerNeed: "accept_or_send_back" }, check: { outcome: "unable" } }),
  task("verified", { state: "verified", ownerStatus: { group: "can_close" } }), task("closed", { state: "verified", ownerStatus: { group: "closed" }, closedBy: "owner" }),
  task("stopped", { state: "stopped", ownerStatus: { group: "can_close" } }),
  task("failed", { state: "failed", nativeError: { outcome: "failed" }, ownerStatus: { group: "needs_owner", ownerNeed: "stopped_answering" } }),
]
const conversations = [{ id: "coord", title: "Coordinator" }, ...tasks.map(item => ({ id: item.conversationId, title: item.title }))]
const overview = { tasks, coordinatorConversationId: "coord" }
const view = buildCodevalancheStudioDecisions({ workspaceId: "w1", conversations, running: [], projections: new Map(), tasks, overview } as never)
const dock = buildCodevalancheStudioWorkerDock(view)
const team = buildCodevalancheStudioTeam({ workspaceId: "w1", overview, view, running: [], coordinatorTitle: "Coordinator" } as never)

test("one agent, one state: the panel, its numbers and the dock agree for every state an agent can have", () => {
  const section = new Map(team.rows.map(row => [row.conversationId, row.section]))
  const wrong: string[] = []
  const expect = (rows: readonly { conversationId: string }[], where: string, sections: string[]) => {
    for (const row of rows) if (!sections.includes(section.get(row.conversationId)!)) wrong.push(`${row.conversationId}: ${where} in the dock, ${section.get(row.conversationId)} in the panel`)
  }
  expect(view.waiting as never, "a decision", ["decide"])
  expect(dock.working.filter(row => row.status === "working"), "working", ["working"])
  expect(dock.working.filter(row => row.status !== "working"), "waiting", ["waiting", "attention"])
  expect(dock.toCheck, "to check", ["check"])
  expect(dock.finished, "finished", ["finished"])
  assert.deepEqual(wrong, [])
  assert.equal(Object.values(team.counts).reduce((sum, n) => sum + n, 0), tasks.length, "every agent is counted once")
  const placed = new Set([...view.waiting as never as { conversationId: string }[], ...dock.working, ...dock.toCheck, ...dock.finished].map(row => row.conversationId))
  assert.deepEqual(tasks.filter(item => !placed.has(item.conversationId)).map(item => item.assignmentId), ["closed"], "the dock leaves out only what is closed")
})
