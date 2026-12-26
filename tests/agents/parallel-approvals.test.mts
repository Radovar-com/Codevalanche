import assert from "node:assert/strict"
import test from "node:test"
import { findCodevalancheAgentStudioOlderPendingApprovals, findCodevalancheAgentStudioPendingApproval } from "../../lib/agent/codevalancheAgentStudioPendingApproval.ts"
import { presentCodevalancheAgentStudioSendDecisions } from "../../lib/agent/codevalancheChatStudioPresentation.ts"
import { buildCodevalancheResponseTimelineParts } from "../../app/studio/_components/codevalancheResponseTimelineModel.ts"
import { buildCodevalancheStudioDecisions } from "../../app/studio/_components/codevalancheStudioDecisionsModel.ts"
import { sendCodevalancheAgentApprovalAnswer } from "../../app/studio/_components/containers/agentChatHumanAnswerSend.ts"

// F06: an agent may ask for several approvals in one turn. Each is a card of its own, the oldest first.
const ask = (seq: number, id: string, command: string | null) => ({ runId: "r1", seq, ts: "", kind: "approval.requested",
  payload: { approvalId: id, scope: "terminal.exec", nativeRequest: command ? { commandPreview: command } : {} } })
const tool = (seq: number, command: string) => ({ runId: "r1", seq, ts: "", kind: "tool.requested",
  payload: { toolCallId: `t${seq}`, capabilityId: "terminal.exec", input: { command } } })
const events = [ask(2, "a", "npm run a"), ask(3, "b", "npm run b"), ask(4, "c", "npm run c")] as never
const project = (...pendingApprovalIds: string[]) => {
  const state = { pendingApprovalIds, toolCalls: [] } as never
  return { runId: "r1", status: "running", pendingApproval: findCodevalancheAgentStudioPendingApproval(state, events), pendingRemoteApproval: null,
    olderPendingApprovals: findCodevalancheAgentStudioOlderPendingApprovals(state, events), pendingUserQuestion: null, childActivities: [], messageParts: [], timeline: [] }
}

test("the chat shows every approval of the turn, and answering one leaves the others", () => {
  const cards = (...ids: string[]) => buildCodevalancheResponseTimelineParts({ projection: project(...ids), runHistory: [], isRunningAgent: true, runningStatusLabel: "",
    runningElapsedMs: 0, showLiveStatus: false, runningReviewCompare: null, workspaceRevisionNotice: null } as never)
    .flatMap(part => part.kind === "approval" ? [[part.approvalId, part.commandPreview]] : [])
  assert.deepEqual(cards("a", "b", "c"), [["a", "npm run a"], ["b", "npm run b"], ["c", "npm run c"]])
  assert.deepEqual(cards("a", "c"), [["a", "npm run a"], ["c", "npm run c"]])
  assert.deepEqual(cards("a"), [["a", "npm run a"]])
})

test("an older approval is paired with the command asked before it, never a later one", () => {
  const plain = [tool(1, "first"), ask(2, "a", null), tool(3, "second"), ask(4, "b", null)] as never
  const state = { pendingApprovalIds: ["a", "b"], toolCalls: [] } as never
  assert.deepEqual(findCodevalancheAgentStudioOlderPendingApprovals(state, plain).map(card => card.commandPreview), ["first"])
  assert.equal(findCodevalancheAgentStudioPendingApproval(state, plain)?.commandPreview, "second")
})

test("the panel gives them one at a time, counted, the oldest first", () => {
  const waiting = (hidden: string[]) => buildCodevalancheStudioDecisions({ workspaceId: "w", conversations: [{ id: "c1", title: "Pay" }],
    running: [{ runId: "r1", workspaceId: "w", conversationId: "c1", needsAttention: "approval", liveness: "live" }],
    projections: new Map([["r1", project("a", "b")]]) as never, hidden: new Set(hidden) }).waiting as never as { key: string; approval: { approvalId: string }; index: number; of: number }[]
  const [first] = waiting([])
  assert.deepEqual([first!.approval.approvalId, first!.index, first!.of], ["a", 1, 2])
  assert.deepEqual(waiting([first!.key]).map(card => [card.approval.approvalId, card.of]), [["b", 1]])
})

test("the answer to an older card names that card's own request", async () => {
  const bodies: Record<string, unknown>[] = []
  await sendCodevalancheAgentApprovalAnswer({ projection: project("a", "b") as never, approvalId: "a", scope: "terminal.exec", choice: "once",
    client: { async approve(body) { bodies.push(body as never); return { ok: true } as never } } })
  assert.deepEqual([bodies[0]!.approvalId, bodies[0]!.expectedRequestRevision], ["a", 2])
})

test("a live update drops the older cards once they are answered", () => {
  const decide = (previous: object, ...pendingApprovalIds: string[]) => presentCodevalancheAgentStudioSendDecisions(previous as never, { status: "waiting_approval", cancelRequested: false,
    pendingApprovalIds, requestedApprovalToolIds: [], question: null, planId: null, activeTool: null, runningExternalToolCallId: null } as never, events)
  const both = decide({ ...project(), olderPendingApprovals: undefined }, "a", "b")
  assert.deepEqual([both.olderPendingApprovals?.map(card => card.approvalId), both.pendingApproval?.approvalId], [["a"], "b"])
  const one = decide(both, "b")
  assert.deepEqual([one.olderPendingApprovals, one.pendingApproval?.approvalId], [[], "b"])
})
