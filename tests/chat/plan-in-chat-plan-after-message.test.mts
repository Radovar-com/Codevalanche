import assert from "node:assert/strict"
import test from "node:test"

import {
  compareCodevalanchePlanAfterMessage,
  rememberCodevalanchePlanBeforeMessage,
} from "../../app/studio/_components/codevalanchePlanAfterMessageModel.ts"

/**
 * Plan in chat 4.2 (Maintainer, 7 Dec 2026, variant A): after the agent read the
 * person's message, the steps that appeared read "new" and the steps whose
 * words changed read "changed", against the last list written before the
 * message was read. The notes go with the turn.
 */
const step = (id: string, title: string, state: "pending" | "in_progress" | "done" = "pending") => ({ id, title, state })

test("4.2 steps added after the message read new, reworded steps read changed, and the next turn starts clean", () => {
  const before = [step("1", "Read the screens", "done"), step("2", "Wire the rules", "in_progress"), step("3", "Run the tests")]
  const after = [step("1", "Read the screens", "done"), step("2", "Wire the RO rules to the screens", "in_progress"), step("3", "Add the dark theme"), step("4", "Run the tests")]
  const compared = compareCodevalanchePlanAfterMessage(before, after)
  assert.deepEqual(compared.marks, { 2: "changed", 3: "new" })
  assert.equal(compared.previous, null, "nothing ticked was dropped")
  // M4: a plan first written after the message has nothing to compare with.
  assert.deepEqual(compareCodevalanchePlanAfterMessage(null, after).marks, {})

  // The list kept is the one on screen while the message waited; once read it stays, the next run drops it.
  let kept = rememberCodevalanchePlanBeforeMessage({ runId: null, steps: null }, { runId: "run_1", steps: before, messageWaiting: true })
  kept = rememberCodevalanchePlanBeforeMessage(kept, { runId: "run_1", steps: after, messageWaiting: false })
  assert.deepEqual(kept.steps, before)
  kept = rememberCodevalanchePlanBeforeMessage(kept, { runId: "run_2", steps: after, messageWaiting: false })
  assert.equal(kept.steps, null)
})
