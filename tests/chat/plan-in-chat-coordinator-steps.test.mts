import assert from "node:assert/strict"
import test from "node:test"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const { describeCodevalancheCoordinatorStepsPlan } = await import("../../app/studio/_components/codevalancheCoordinatorStepsPlan.ts")

/**
 * Plan in chat 5.1 (Maintainer, 7 Dec 2026, variant A): in the window of an agent
 * the Coordinator assigned, the Coordinator's steps ARE the plan -- no frame,
 * "Steps from the Coordinator · 1 of 4", the same ticks as an ordinary plan --
 * and the agent's own plan does not stand beside them: one list on screen.
 */
test("5.1 the Coordinator's steps are the agent's plan, and its own plan stays out", () => {
  const steps = [{ text: "Read the screens", done: true }, { text: "Wire the rules", done: false }, { text: "Run the tests", done: false }, { text: "Report", done: false }]
  const plan = describeCodevalancheCoordinatorStepsPlan({ steps, working: true })
  assert.ok(plan)
  assert.equal(plan.header, "Steps from the Coordinator · 1 of 4")
  assert.deepEqual(plan.steps.map((step) => step.state), ["done", "in_progress", "pending", "pending"])
  assert.equal(plan.currentStepId, "1")
  assert.equal(plan.hidesOwnPlan, true)
  // An agent the Coordinator gave no steps keeps its own plan (5.2).
  assert.equal(describeCodevalancheCoordinatorStepsPlan({ steps: [], working: true }), null)
  assert.equal(describeCodevalancheCoordinatorStepsPlan({ steps: undefined, working: false }), null)
  // A turn that is not working marks no step as current.
  assert.deepEqual(describeCodevalancheCoordinatorStepsPlan({ steps, working: false })!.steps.map((step) => step.state), ["done", "pending", "pending", "pending"])
})

test("5.5 a step a correction of the Coordinator brought reads new", () => {
  const plan = describeCodevalancheCoordinatorStepsPlan({ steps: [{ text: "Read", done: true }, { text: "Add PayPal", done: false, new: true }], working: true })
  assert.deepEqual(plan!.steps.map((step) => step.mark), [null, "new"])
})
