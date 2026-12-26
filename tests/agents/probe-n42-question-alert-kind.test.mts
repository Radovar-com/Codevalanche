// N42: the system alert of a question must say that somebody asks, not that a change waits for approval: its event is
// `question`. Control: a permission request stays `approval`.
import assert from "node:assert/strict"
import test from "node:test"
import { CODEVALANCHE_PROJECTS_NOTIFICATION_START as START, nextCodevalancheProjectsNotifications } from "../../app/studio/_components/codevalancheStudioProjectsNotificationsModel.ts"
import type { ProjectsOverviewView } from "../../lib/projects/codevalancheProjectsView.ts"

function alertOf(tasks: object[], ownerQuestions: object[] = []) {
  const next = (state: typeof START, overview: object) => nextCodevalancheProjectsNotifications({ workspaceId: "w", coordinatorConversationId: "lead",
    state, overview: overview as unknown as Pick<ProjectsOverviewView, "tasks" | "ownerQuestions"> })
  const { state } = next(START, { tasks: [], ownerQuestions: [] })
  return next(state, { tasks, ownerQuestions }).send.map(item => String(item.event))
}
const asks = (request: object) => ({ activeAssignment: true, conversationId: "c1", attentionItems: [{ status: "unresolved", itemId: "i1", conversationId: "c1", request }] })

test("probe_n42: control: a permission request alerts as an approval", () => {
  assert.deepEqual(alertOf([asks({ kind: "approval", approvalId: "ap_1", runId: "r1" })]), ["approval"])
})
test("probe_n42: an agent's question alerts as a question", () => {
  assert.deepEqual(alertOf([asks({ kind: "question", requestId: "q_1", runId: "r1" })]), ["question"])
})
test("probe_n42: the Coordinator's question alerts as a question", () => {
  assert.deepEqual(alertOf([], [{ state: "open", requestId: "oq_1" }]), ["question"])
})
test("probe_n42: an answered request is not alerted again while its agent is still shown waiting", () => {
  const next = (state: typeof START, tasks: object[]) => nextCodevalancheProjectsNotifications({ workspaceId: "w", coordinatorConversationId: "lead",
    state, overview: { tasks, ownerQuestions: [] } as unknown as Pick<ProjectsOverviewView, "tasks" | "ownerQuestions"> })
  const waits = (request?: object) => [{ activeAssignment: true, state: "waiting_on_you", conversationId: "c1", attentionItems: [{ status: "unresolved", itemId: "missions:a:r1", conversationId: "c1", ...(request ? { request, requestEventRef: "native-request:r1:7" } : {}) }] }]
  const quiet = next(START, [])
  const asked = next(quiet.state, waits({ kind: "approval", approvalId: "ap_1", runId: "r1" }))
  assert.deepEqual(asked.send.map(item => item.eventId), ["codevalanche-approval:ap_1"])
  // Allowed: the run has no request any more, the agent's row says "waiting" until the next pass (up to 2 s).
  const allowed = next(asked.state, waits())
  assert.deepEqual(allowed.send.map(item => item.eventId), [])
  assert.deepEqual(next(allowed.state, waits({ kind: "approval", approvalId: "ap_2", runId: "r1" })).send.map(item => item.eventId), ["codevalanche-approval:ap_2"], "the next request is alerted")
})
