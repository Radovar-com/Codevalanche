import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheStudioTeam } from "../../app/studio/_components/codevalancheStudioTeamModel.ts"
import { codevalancheStudioFailedCheckRows } from "../../app/studio/_components/codevalancheStudioEvidenceModel.ts"

const task = (id: string, more: object) => ({ assignmentId: id, conversationId: `chat-${id}`, title: id, updatedAt: "2026-12-23T10:00:00Z", ...more })
const team = (tasks: object[]) => buildCodevalancheStudioTeam({ workspaceId: "w1", overview: { tasks, coordinatorConversationId: "coord" },
  view: { waiting: [], waitingConversationIds: [] }, running: [], coordinatorTitle: "C" } as never).rows.map(row => row.state)

test("work the engine integrated (merge.state delivered) is told as merged", () => {
  const merge = { state: "delivered" }
  assert.deepEqual(team([task("a", { state: "verified", ownerStatus: { group: "can_close" }, merge }), task("b", { state: "reported", ownerStatus: { group: "closed" }, merge })]),
    ["merged", "merged_unverified"])
})

test("each reason why a check gave no answer is said", () => {
  const evidence = { kind: "command", command: "npm test", exitCode: 0 }
  const silent = ["agent_tests_failed", "check_output_unavailable", "no_tests_run"].filter(reason =>
    !codevalancheStudioFailedCheckRows({ outcome: "unable", note: null, tests: null, round: 1, reason, evidence } as never, key => key).some(row => row.id === "reason"))
  assert.deepEqual(silent, [])
})
