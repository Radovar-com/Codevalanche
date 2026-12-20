import assert from "node:assert/strict"
import test from "node:test"
import { readBank, TEST_DERIVED_BANK, verifyBank } from "../../scripts/astra123/replay-bank.mts"

// The semi-synthetic bank only generates 13 event kinds. These journals come from the
// repository's own tests and carry approvals, questions, plans, budgets, recovery and
// external diffs, so a change to those reductions fails here instead of passing silently.
const OWNER_KINDS = [
  "approval.batched", "approval.granted", "approval.rejected", "approval.requested", "budget.updated", "claim.waived",
  "evidence.added", "external_diff.decided", "external_diff.decision_requested", "plan.proposed", "run.cancel.requested",
  "run.cancelled", "run.checkpointed", "run.failed", "run.finished", "run.recovery.decision", "run.started", "tool.exited",
  "tool.failed", "tool.provider_entered", "tool.requested", "tool.resolved", "tool.started", "tool.stderr", "tool.stdout",
  "user_question.answered", "user_question.cancelled", "user_question.requested", "user_question.resume_started", "user_question.timed_out",
]

test("Astra123 test-derived bank covers every event kind the chat owner reduces", () => {
  const conversations = readBank(TEST_DERIVED_BANK)
  assert.equal(conversations.length, 102)
  for (const item of conversations) assert.equal(item.provenance, "test-derived")
  const kinds = new Set(conversations.flatMap(item => item.events.map(event => event.kind as string)))
  assert.deepEqual(OWNER_KINDS.filter(kind => !kinds.has(kind)), [])
})

test("Astra123 test-derived bank replays identically to the baseline references", async () => {
  const result = await verifyBank(TEST_DERIVED_BANK)
  assert.deepEqual(result, { conversations: 102, prefixes: 1988, real: 0, semiSynthetic: 0, testDerived: 102 })
})
