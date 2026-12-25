import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"
import { buildSync } from "esbuild"
import { buildCodevalancheStudioDecisions } from "../../app/studio/_components/codevalancheStudioDecisionsModel.ts"
import { buildCodevalancheStudioTeam } from "../../app/studio/_components/codevalancheStudioTeamModel.ts"
import { buildCodevalancheStudioWorkerDock } from "../../app/studio/_components/codevalancheStudioCoordinatorWorkerDockModel.ts"
import { codevalancheStudioMergeCard } from "../../app/studio/_components/codevalancheStudioMergeCardModel.ts"

const compiled = buildSync({
  stdin: { contents: 'export { codevalancheStudioAgentBand } from "../../app/studio/_components/CodevalancheStudioAgentBands.tsx"', resolveDir: import.meta.dirname },
  bundle: true, platform: "node", packages: "external", format: "cjs", write: false, jsx: "automatic", loader: { ".png": "empty", ".svg": "empty" },
}).outputFiles[0]!.text
const loaded = { exports: {} as { codevalancheStudioAgentBand: (task: unknown, closed: boolean, active?: boolean) => string | null } }
new Function("require", "module", "exports", compiled)(createRequire(import.meta.url), loaded, loaded.exports)
const band = loaded.exports.codevalancheStudioAgentBand

// N77: a check that failed, before the Coordinator sends the work back.
const failed = { outcome: "failed", note: "Export is wrong.", tests: null, round: 1 }
const task = (id: string, check: object | null) => ({ assignmentId: id, conversationId: `chat-${id}`, title: id, state: "done_not_verified",
  ownerStatus: { group: "to_check" }, check, merge: { state: "none", reason: "check_changed", branch: "b", target: "main" } })
const tasks = [task("failed", failed), task("unchecked", null), task("stale", { ...failed, verification: "stale" }), task("again", { ...failed, checking: true })]
const overview = { tasks, coordinatorConversationId: "coord" }
const view = buildCodevalancheStudioDecisions({ workspaceId: "w1", conversations: tasks.map(item => ({ id: item.conversationId, title: item.title })), running: [], projections: new Map(), tasks, overview } as never)

test("the panel and the dock say the check failed, not that the work waits for one", () => {
  const team = buildCodevalancheStudioTeam({ workspaceId: "w1", overview, view, running: [], coordinatorTitle: "Coordinator" } as never)
  assert.deepEqual(Object.fromEntries(team.rows.map(row => [row.title, `${row.section}:${row.state}`])),
    { failed: "check:check_failed", unchecked: "check:to_check", stale: "check:to_check", again: "check:to_check" })
  assert.deepEqual(Object.fromEntries(buildCodevalancheStudioWorkerDock(view).toCheck.map(row => [row.title, row.status])),
    { failed: "checkFailed", unchecked: "checking", stale: "checking", again: "checking" })
})

test("the agent's thread says it too, unless its next turn already runs", () => {
  assert.equal(band(tasks[0], false), "checkFailed")
  assert.equal(band(tasks[0], false, true), null)
  assert.equal(band(tasks[1], false), null)
  assert.equal(band({ ...tasks[0], verifierOf: { threadId: "a", title: "A" } }, false), null)
})

test("no line claims that files changed after a check that failed", () => {
  assert.equal(codevalancheStudioMergeCard(tasks[0] as never), null)
  assert.equal(codevalancheStudioMergeCard(tasks[2] as never)?.lines[0]?.key, "studio.coordinator.mergeCard.stale", "control: work that did change")
})
