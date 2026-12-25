import assert from "node:assert/strict"
import test from "node:test"
import { sendCodevalancheAgentApprovalAnswer } from "../../app/studio/_components/containers/agentChatHumanAnswerSend.ts"
import { parseCodevalancheAgentEventLine } from "../../lib/agent/codevalancheAgentDurableEventLogFileUtils.ts"
import { replayCodevalancheAgentRun } from "../../lib/agent/codevalancheAgentRunReplay.ts"
import {
  findCodevalancheAgentStudioOlderPendingApprovals,
  findCodevalancheAgentStudioPendingApproval,
  listCodevalancheAgentStudioPendingApprovals,
} from "../../lib/agent/codevalancheAgentStudioPendingApproval.ts"
import { ProjectsAttentionViewSchema, readProjectsAttentionView } from "../../lib/projects/codevalancheProjectsAttentionView.ts"

const runId = "run_fixture"
const approval = {
  kind: "approval", runId, approvalId: "approval_network_1", scope: "network",
  command: null, cwd: null, complete: true, risk: "unknown",
}
function question(size: number) {
  return {
    kind: "question", runId: "run_choices", requestId: "question_fixture", complete: true,
    expiresAt: "2125-12-08T00:00:03.000Z",
    questions: [{
      id: "question_1", prompt: "Choose an option", multiSelect: false, allowOther: true,
      options: Array.from({ length: size }, (_, i) => ({ id: `option_${i + 1}`, label: `Choice ${i + 1}` })),
    }],
  }
}
function item(id: string, request: object) {
  return {
    itemId: id, requestRevision: 1, requestReceiptRef: `receipt_${id}`, itemRevision: 1,
    status: "unresolved", label: `Request ${id}`, threadId: `thread_${id}`, conversationId: `conversation_${id}`, request,
  }
}
const first = item("first", approval)
const last = item("last", question(2))
function view(...items: unknown[]) {
  return { registryRevision: 2, materializationRevision: 3, blocks: [{
    blockRef: "block_fixture", messageId: "message_fixture", conversationId: "conversation_fixture",
    publicationReceiptRef: "publication_fixture", items,
  }] }
}

test("1.1.90 engine choices survive the full Projects read alongside a network approval", () => {
  // Historical producer samples, independent of the current generated policy.
  for (const size of [12, 13, 20]) {
    const sample = view(first, item("choices", question(size)))
    const expected = structuredClone(sample)
    assert.deepEqual(ProjectsAttentionViewSchema.parse(sample), expected)
    assert.deepEqual(readProjectsAttentionView(sample).blocks[0].items, expected.blocks[0].items)
  }
})

for (const [label, request] of [
  ["unknown scope", { ...approval, scope: "future.permission" }],
  ["unknown kind", { ...approval, kind: "future_approval" }],
  ["unknown risk", { ...approval, risk: "future_risk" }],
  ["malformed question", { ...question(2), questions: null }],
] as const) {
  test(`Projects keeps both valid neighbors and marks the ${label} row unavailable`, () => {
    const middle = item("middle", request)
    const sample = view(first, middle, last)
    const before = structuredClone(sample)
    const result = readProjectsAttentionView(sample)
    assert.deepEqual(sample, before)
    assert.equal(result.blocks.length, 1)
    const block = result.blocks[0]
    assert.equal(block.invalidItems, undefined)
    assert.equal(block.items.length, 3)
    assert.deepEqual(block.items[0], first)
    assert.deepEqual(block.items[2], last)
    const row = block.items[1]
    assert.equal(row.itemId, middle.itemId)
    assert.equal(row.status, "unresolved")
    assert.equal(row.label, middle.label)
    assert.equal(row.unsupported, true)
    assert.equal(Object.hasOwn(row, "request"), false)
  })
}

test("an unidentifiable Projects row is counted and never replaces an actionable neighbor", () => {
  const block = readProjectsAttentionView(view(first, null, last)).blocks[0]
  assert.equal(block.invalidItems, 1)
  assert.deepEqual(block.items, [first, last])
})

test("an unreadable block is counted between two readable Projects blocks", () => {
  const left = view(first).blocks[0]
  const right = { ...view(last).blocks[0], blockRef: "block_right", messageId: "message_right", publicationReceiptRef: "receipt_right" }
  const result = readProjectsAttentionView({ ...view(), blocks: [left, { ...left, items: null }, right] })
  assert.equal(result.invalidBlocks, 1)
  assert.deepEqual(result.blocks, [left, right])
})

test("a broken Projects revision remains an error", () => {
  assert.throws(() => readProjectsAttentionView({ ...view(first, last), registryRevision: -1 }))
})

for (const approvalId of ["native_codex_fixture", "approval_remote_execute_1"]) {
  test(`Studio keeps ${approvalId} visible without inferring an approval scope from its ID`, async () => {
    const records = [
      { kind: "run.started", payload: { actor: { id: "fixture", kind: "local_user" }, workspace: { id: "fixture" }, permissionSnapshot: [] } },
      ...[["a", "network"], [approvalId, "future.permission"], ["b", "terminal.exec"]].map(([id, scope]) => ({
        kind: "approval.requested", payload: { approvalId: id, scope, grant: "auto", boundary: "run" },
      })),
    ]
    const events = records.map((event, i) => parseCodevalancheAgentEventLine(JSON.stringify({
      v: 1, runId, seq: i + 1, ts: "2026-01-01T00:00:00.000Z", payloadV: 1, ...event,
    }), i + 1))
    const state = replayCodevalancheAgentRun(events)
    assert.deepEqual(state.effectivePermissions, [])
    const projection = {
      runId, pendingRemoteApproval: null, pendingUserQuestion: null,
      pendingApproval: findCodevalancheAgentStudioPendingApproval(state, events),
      olderPendingApprovals: findCodevalancheAgentStudioOlderPendingApprovals(state, events),
    }
    const cards = listCodevalancheAgentStudioPendingApprovals(projection)
    assert.deepEqual(cards.map(card => [card.approvalId, card.scope]), [
      ["a", "network"], [approvalId, "unsupported"], ["b", "terminal.exec"],
    ])
    const prefix = events.slice(0, -1)
    const active = findCodevalancheAgentStudioPendingApproval(replayCodevalancheAgentRun(prefix), prefix)
    assert.equal(active?.approvalId, approvalId)
    assert.equal(active?.scope, "unsupported")
    const withoutHistory = findCodevalancheAgentStudioPendingApproval({ pendingApprovalIds: [approvalId], toolCalls: [] }, [])
    assert.equal(withoutHistory?.approvalId, approvalId)
    assert.equal(withoutHistory?.scope, "unsupported")
    let sends = 0
    const fetchImpl: typeof fetch = async () => {
      sends++
      throw new Error("Unsupported approvals must never reach the transport")
    }
    for (const choice of ["once", "always", "deny"] as const) {
      for (const scope of [cards[1].scope, "future.permission", "remote.execute"]) {
        assert.equal(await sendCodevalancheAgentApprovalAnswer({ projection, approvalId, scope, choice, fetchImpl }), null)
      }
    }
    assert.equal(sends, 0)
  })
}
