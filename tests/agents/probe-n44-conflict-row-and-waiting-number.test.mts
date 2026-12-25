// N44, the rest. (a) The panel's row of two agents in conflict names the other agent, as its card does, and never shows
// the 40-letter code of the place they meet in. (b) The title over the cards counts requests, as the button above it.
import assert from "node:assert/strict"
import test from "node:test"
import { describeCodevalancheStudioTeamRow } from "../../app/studio/_components/codevalancheStudioTeamText.ts"
import { buildCodevalancheStudioDecisions } from "../../app/studio/_components/codevalancheStudioDecisionsModel.ts"
import { buildCodevalancheStudioTeam } from "../../app/studio/_components/codevalancheStudioTeamModel.ts"
import { buildCodevalancheStudioWorkerDock } from "../../app/studio/_components/codevalancheStudioCoordinatorWorkerDockModel.ts"
import { CODEVALANCHE_COORDINATOR_MESSAGES_EN } from "../../lib/localization/bundles/enCoordinator.ts"

const CODE = "088b5756c1d24f9a8f0b7e6d5c4b3a2918273645"
const t = ((key: string, values: Record<string, unknown> = {}) => String((CODEVALANCHE_COORDINATOR_MESSAGES_EN as Record<string, string>)[key] ?? key).replace(/\{(\w+)\}/gu, (_, name) => String(values[name]))) as never
const task = (id: string, merge: object | null, ownerNeed: string) => ({ assignmentId: id, conversationId: `chat-${id}`, title: id, state: "verified", updatedAt: null, modelId: null, attentionItems: [], ownerStatus: { group: "needs_owner", ownerNeed }, merge })
const read = (tasks: object[], questions = 0) => {
  const overview = { tasks, coordinatorConversationId: "coord", ownerNotices: [], storeNotice: null, ownerQuestions: Array.from({ length: questions }, (_, index) => ({ requestId: `q${index}`, state: "open", question: "Which?", options: [{ label: "A" }, { label: "B" }], atMs: 1 })) }
  const view = buildCodevalancheStudioDecisions({ workspaceId: "w1", conversations: [], running: [], projections: new Map(), tasks, overview } as never)
  return { view, team: buildCodevalancheStudioTeam({ workspaceId: "w1", overview, view, running: [], coordinatorTitle: "Coordinator" } as never) }
}
const line = (merge: object) => {
  const { team } = read([task("Colour", merge, "merge_conflict_choice")])
  assert.equal(team.rows[0]!.decision?.kind, "owner", "control: the request is read")
  return describeCodevalancheStudioTeamRow(team.rows[0]!, t, () => "")
}

test("the row of a conflict between two agents names the other one, not a code", () => {
  assert.equal(line({ state: "conflict", reason: "conflict", target: CODE, files: ["a.txt"], conflictWith: [{ assignmentId: "b", title: "Compact" }] }), "Its work conflicts with “Compact”")
})

test("control: a merge into the project still says where it goes", () => {
  assert.equal(line({ state: "conflict", reason: "conflict", target: "main", files: ["a.txt"] }), "Merging into main waits")
})

test("the title over the cards says as many requests as the button and the list", () => {
  const { view, team } = read([task("Colour", null, "stopped_answering")], 2)
  assert.deepEqual([view.count, team.counts.decide], [3, 3], "control: the button and the list")
  assert.equal(view.waiting.length, 2, "control: the Coordinator's questions stand one at a time")
  assert.equal(buildCodevalancheStudioWorkerDock(view).decisions, 3)
})
