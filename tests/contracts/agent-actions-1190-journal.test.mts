import assert from "node:assert/strict"
import test from "node:test"
import { projectHumanQuestionRequest } from "../../lib/agent/codevalancheAgentHumanRequestOccurrence.ts"
import { findCodevalancheAgentStudioPendingApproval } from "../../lib/agent/codevalancheAgentStudioPendingApproval.ts"
import { sharedRunJournal } from "../_helpers/sharedRunStates.mts"

// What the window makes of a journal written by 1.1.90. Reading that journal, its states and
// the bytes left as they were: codevalanche-agent-runtime/tests/run_states_shared_cases.rs.

test("1.1.90 network approval stays pending until an explicit grant is read", () => {
  const { events: prefix, state: pending } = sharedRunJournal("1.1.90 network approval granted", 3)
  assert.equal(pending.status, "waiting_approval")
  assert.deepEqual(pending.pendingApprovalIds, ["approval_network_1"])
  assert.deepEqual(pending.effectivePermissions, [])
  const card = findCodevalancheAgentStudioPendingApproval(pending, prefix)
  assert.equal(card?.scope, "network")
  assert.equal(card?.approvalId, "approval_network_1")
  assert.equal(card?.expectedRequestEventRef, "native-request:run_fixture:3")
  assert.equal(card?.expectedRequestRevision, 3)
  const { events, state: granted } = sharedRunJournal("1.1.90 network approval granted")
  assert.equal(granted.status, "running")
  assert.deepEqual(granted.pendingApprovalIds, [])
  assert.deepEqual(granted.effectivePermissions, [{ scope: "network", grant: "auto", boundary: "run" }])
  assert.equal(findCodevalancheAgentStudioPendingApproval(granted, events), null)
})

test("1.1.90 question preserves choices, occurrence and the recorded answer", () => {
  const { events: prefix, state: pending } = sharedRunJournal("1.1.90 question answered", 4)
  assert.equal(pending.status, "waiting_user_input")
  assert.deepEqual(projectHumanQuestionRequest(pending.pendingUserQuestion, prefix), {
    requestId: "question_fixture", toolCallId: "tool_agent", providerId: "fixture",
    expiresAt: "2125-12-08T00:00:03.000Z",
    questions: [{
      id: "question_1", prompt: "Choose an option", header: "Choice", multiSelect: false, allowOther: true,
      options: [{ id: "option_1", label: "First" }, { id: "option_2", label: "Second", description: "Second choice" }],
    }],
    status: "waiting", answers: null, requestedAt: "2026-01-01T00:00:03.000Z",
    expectedRequestEventRef: "native-request:run_fixture:4", expectedRequestRevision: 4,
  })
  const { state: answered } = sharedRunJournal("1.1.90 question answered")
  assert.equal(answered.status, "running")
  assert.equal(answered.pendingUserQuestion?.status, "answered")
  assert.deepEqual(answered.pendingUserQuestion?.answers, { question_1: { selectedOptionIds: ["option_2"] } })
})
