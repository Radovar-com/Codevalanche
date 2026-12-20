import assert from "node:assert/strict"
import test from "node:test"

import {
  applyCodevalanchePlanAfterMessage,
  compareCodevalanchePlanAfterMessage,
} from "../../app/studio/_components/codevalanchePlanAfterMessageModel.ts"

/**
 * Plan in chat 4.3 (Maintainer, 7 Dec 2026, variant A): when the list the agent
 * wrote after the person's message dropped steps it had already ticked, one
 * line stays above the plan and opens the old list: "Plan before your
 * message · 2 of 5". When nothing of the old list is left: "Plan abandoned ·
 * 2 of 5". The plan drawn is still the agent's last list (4.5).
 */
const step = (id: string, title: string, state: "pending" | "in_progress" | "done" = "pending") => ({ id, title, state })
const before = [
  step("1", "Read the screens", "done"),
  step("2", "Draft the layout", "done"),
  step("3", "Wire the rules", "in_progress"),
  step("4", "Run the tests"),
  step("5", "Write the notes"),
]

test("4.3 dropped ticked steps leave 'Plan before your message', a replaced plan leaves 'Plan abandoned'", () => {
  const changedCourse = [step("1", "Read the screens", "done"), step("2", "Wire the rules", "in_progress"), step("3", "Run the tests")]
  const dropped = compareCodevalanchePlanAfterMessage(before, changedCourse)
  assert.equal(dropped.previous?.line, "Plan before your message · 2 of 5")
  assert.equal(dropped.previous?.steps.length, 5)
  const drawn = applyCodevalanchePlanAfterMessage({ steps: changedCourse.map((entry) => ({ ...entry })), previousPlan: null }, dropped)
  assert.deepEqual(drawn.steps.map((entry) => entry.title), changedCourse.map((entry) => entry.title), "the plan drawn is the agent's last list")
  assert.equal(drawn.previousPlan?.line, "Plan before your message · 2 of 5")

  const replaced = compareCodevalanchePlanAfterMessage(before, [step("1", "Package the app"), step("2", "Ship it")])
  assert.equal(replaced.previous?.line, "Plan abandoned · 2 of 5")
  assert.deepEqual(replaced.marks, {}, "a new plan from zero carries no 'new'")

  // Only added steps: nothing ticked was lost, no line.
  assert.equal(compareCodevalanchePlanAfterMessage(before, [...before, step("6", "Add the dark theme")]).previous, null)
})
