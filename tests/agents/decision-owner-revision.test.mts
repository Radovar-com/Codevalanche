import assert from "node:assert/strict"
import test from "node:test"
import type { ProjectsOverviewTask } from "../../lib/projects/codevalancheProjectsView.ts"
import { codevalancheStudioAppliedDecision } from "../../app/studio/_components/codevalancheStudioAppliedDecision.ts"
import { buildCodevalancheStudioDecisions } from "../../app/studio/_components/codevalancheStudioDecisionsModel.ts"

const closed = { assignmentId: "a", assignmentRevision: 8, conversationId: "chat", title: "Report",
  state: "done_not_verified", activeAssignment: false, ownerStatus: { group: "closed" }, closedBy: "owner",
  worktreePath: "copy", check: { outcome: "failed", correctionsEnded: true } }
const delivered = { state: "delivered", branch: "earlier", target: "main" }
const decision = (fields: object) => codevalancheStudioAppliedDecision({ ...closed, ...fields } as ProjectsOverviewTask)

test("a stale choice reports the owner's acceptance in the copy even after an earlier delivery", () => {
  const copy = { key: "studio.coordinator.band.closedByYou", detail: { key: "studio.coordinator.decision.acceptCopy" } }
  assert.deepEqual(decision({ merge: delivered, acceptedFiles: [{ path: "report.md" }] }), copy)
  assert.deepEqual(decision({ acceptedFiles: [] }), copy)
  assert.deepEqual(decision({ check: { outcome: "unable" } }), copy)
  assert.deepEqual(decision({ worktreePath: null }), { key: "studio.coordinator.band.closedByYou" })
  assert.deepEqual(decision({ closedBy: "coordinator" }), { key: "studio.coordinator.band.closedByCoordinator" })
  assert.deepEqual(decision({ state: "verified", check: { outcome: "passed" }, merge: delivered }),
    { key: "studio.coordinator.band.merged", values: { branch: "earlier", target: "main" } })
})

test("a failed answer hides only its own revision while the next owner decision remains available", () => {
  const task = (revision: number) => ({ ...closed, closedBy: undefined, activeAssignment: true, assignmentRevision: revision,
    ownerStatus: { group: "needs_owner", ownerNeed: "accept_or_send_back" } } as ProjectsOverviewTask)
  const view = (revision: number, hidden = new Set<string>()) => buildCodevalancheStudioDecisions({
    workspaceId: "project", conversations: [{ id: "chat", title: "Report" }], running: [], projections: new Map(),
    tasks: [task(revision)], hidden,
  })
  const original = view(7).waiting[0]!
  assert.equal(original.kind, "owner")
  const hidden = new Set([original.key])
  assert.equal(view(7, hidden).waiting.length, 0)
  assert.equal(codevalancheStudioAppliedDecision(task(8)), null)
  const current = view(8, hidden)
  assert.equal(current.count, 1)
  assert.equal(current.waiting.length, 1)
  const card = current.waiting[0]!
  assert.equal(card.kind, "owner")
  assert.equal(card.task.assignmentRevision, 8)
  assert.notEqual(card.key, original.key)
})
