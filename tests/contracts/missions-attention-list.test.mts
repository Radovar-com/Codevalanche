import assert from "node:assert/strict"
import test from "node:test"
import { ProjectsAttentionViewSchema, readProjectsAttentionView } from "../../lib/projects/codevalancheProjectsAttentionView.ts"

const block = "missions:agent_1:run_a"
function item(seq: number) {
  return {
    itemId: seq === 3 ? block : `${block}:${seq}`, requestRevision: seq,
    requestReceiptRef: "missions:agent_1", itemRevision: 1, status: "unresolved", label: "Tests",
    threadId: "agent_1", conversationId: "cwc_a", requestEventRef: `native-request:run_a:${seq}`,
  }
}
function approval(seq: number) {
  return { ...item(seq), request: { kind: "approval", approvalId: `id_${seq}`, scope: "terminal.exec",
    runId: "run_a", complete: true, risk: "benign", command: "npm test", cwd: "/w" } }
}
const first = approval(3), last = approval(5)
function view(...items: unknown[]) {
  return { registryRevision: 1, materializationRevision: 1, blocks: [{ blockRef: block, messageId: "posted",
    conversationId: "cwc_coordinator", publicationReceiptRef: block, items }] }
}

test("a new request kind breaks strict readers even when both neighbors are valid", () => {
  const sample = view(first, { ...item(4), request: { kind: "unsupported" } }, last)
  assert.equal(ProjectsAttentionViewSchema.safeParse(sample).success, false)
  assert.deepEqual(readProjectsAttentionView(sample).blocks[0].items, [first, { ...item(4), unsupported: true }, last])
})

test("a Missions occurrence without a readable card has no inline action or link", () => {
  const sample = view(first, item(4), last)
  assert.deepEqual(ProjectsAttentionViewSchema.parse(sample), sample)
  assert.deepEqual(readProjectsAttentionView(sample).blocks[0].items, [first, { ...item(4), unsupported: true }, last])
})

test("a missing event remains distinct from an ordinary conversation link", () => {
  const { requestEventRef: _event, ...generic } = item(3)
  const missing = { ...generic, itemId: `${block}:unavailable:2`, requestRevision: 1 }
  const sample = view(generic, last, missing)
  assert.deepEqual(ProjectsAttentionViewSchema.parse(sample), sample)
  assert.deepEqual(readProjectsAttentionView(sample).blocks[0].items, [generic, last, { ...missing, unsupported: true }])
})

test("a non-Missions link keeps its original meaning", () => {
  const link = { ...item(4), itemId: "other:4" }
  assert.deepEqual(readProjectsAttentionView(view(link)).blocks[0].items, [link])
})
